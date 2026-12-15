import { describe, expect, it } from "vitest";
import { bytesToBase64, sha256Hex } from "../src/lib/crypto.js";
import {
  EDGE_IO_TICKET_PREFIX,
  MAX_EDGE_IO_SUBREQUESTS,
  MAX_EDGE_IO_TICKET_TTL_MS,
  createSealedSecretGrant,
  openEdgeIoTicket,
  sealEdgeIoTicket,
  type EdgeIoTicketPayload,
} from "../src/edge/io-ticket.js";
import {
  createSsePassThroughTransform,
  proxyLlmSseStream,
  resolveLlmUpstreamUrl,
} from "../src/edge/llm-proxy.js";
import {
  MAX_PROXY_RESPONSE_BYTES,
  callStatelessMcpTool,
  createSubrequestBudget,
  proxyHttpRequest,
  redactWithNeedles,
} from "../src/edge/http-mcp-proxy.js";
import {
  createCacheApiPollerStateAdapter,
  createD1PollerStateAdapter,
  createMemoryPollerStateAdapter,
  pollLivingSource,
  type D1PollerDatabase,
  type LivingPollerStateAdapter,
  type LivingSourceState,
} from "../src/edge/living-poller.js";

const MASTER_KEY = "test-vault-master-key-for-edge-io-tickets-2026";
const BASE_NOW = 1_770_000_000_000;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function makeTicketPayload(overrides: Partial<EdgeIoTicketPayload> = {}): EdgeIoTicketPayload {
  return {
    v: 1,
    jti: "ticket-jti-001",
    owner: "owner-alice",
    sessionId: "sess-123",
    turnId: "turn-456",
    exp: BASE_NOW + 60_000,
    maxSubrequests: 10,
    secrets: [
      createSealedSecretGrant({
        name: "GITHUB_TOKEN",
        origin: "https://api.github.com",
        value: "ghp_superSecretTokenValue+1234/=",
      }),
    ],
    ...overrides,
  };
}

function streamFromChunks(chunks: readonly string[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

describe("io-ticket (HKDF-SHA256 + AES-256-GCM)", () => {
  it("seals and opens a ticket round-trip with distinct IVs per seal", async () => {
    const payload = makeTicketPayload();
    const aad = {
      owner: payload.owner,
      sessionId: payload.sessionId,
      turnId: payload.turnId,
    };

    const tokenA = await sealEdgeIoTicket(payload, MASTER_KEY, { now: BASE_NOW });
    const tokenB = await sealEdgeIoTicket(payload, MASTER_KEY, { now: BASE_NOW });

    expect(tokenA.startsWith(EDGE_IO_TICKET_PREFIX)).toBe(true);
    expect(tokenA).not.toBe(tokenB);

    const opened = await openEdgeIoTicket(tokenA, MASTER_KEY, aad, { now: BASE_NOW + 1_000 });
    expect(opened).toEqual({ ok: true, payload });
  });

  it("fails closed on ciphertext tampering, IV tampering, malformed tokens, and wrong key", async () => {
    const payload = makeTicketPayload();
    const aad = { owner: payload.owner, sessionId: payload.sessionId, turnId: payload.turnId };
    const token = await sealEdgeIoTicket(payload, MASTER_KEY, { now: BASE_NOW });

    const parts = token.slice(EDGE_IO_TICKET_PREFIX.length).split(".");
    expect(parts).toHaveLength(2);
    const [ivPart, ctPart] = parts as [string, string];

    const flipChar = (s: string) => (s[0] === "A" ? "B" : "A") + s.slice(1);
    const tamperedCt = `${EDGE_IO_TICKET_PREFIX}${ivPart}.${flipChar(ctPart)}`;
    const tamperedIv = `${EDGE_IO_TICKET_PREFIX}${flipChar(ivPart)}.${ctPart}`;

    expect(await openEdgeIoTicket(tamperedCt, MASTER_KEY, aad, { now: BASE_NOW })).toEqual({
      ok: false,
      reason: "decrypt_failed",
    });
    expect(await openEdgeIoTicket(tamperedIv, MASTER_KEY, aad, { now: BASE_NOW })).toEqual({
      ok: false,
      reason: "decrypt_failed",
    });
    expect(await openEdgeIoTicket(token, "wrong-master-key", aad, { now: BASE_NOW })).toEqual({
      ok: false,
      reason: "decrypt_failed",
    });
    expect(await openEdgeIoTicket("bad-prefix.abc.def", MASTER_KEY, aad, { now: BASE_NOW })).toEqual({
      ok: false,
      reason: "malformed_ticket",
    });
    expect(await openEdgeIoTicket(token, "   ", aad, { now: BASE_NOW })).toEqual({
      ok: false,
      reason: "missing_master_key",
    });
  });

  it("fails closed on wrong AAD (owner, sessionId, or turnId)", async () => {
    const payload = makeTicketPayload();
    const token = await sealEdgeIoTicket(payload, MASTER_KEY, { now: BASE_NOW });

    expect(
      await openEdgeIoTicket(
        token,
        MASTER_KEY,
        { owner: "owner-bob", sessionId: payload.sessionId, turnId: payload.turnId },
        { now: BASE_NOW },
      ),
    ).toEqual({ ok: false, reason: "decrypt_failed" });

    expect(
      await openEdgeIoTicket(
        token,
        MASTER_KEY,
        { owner: payload.owner, sessionId: "other-session", turnId: payload.turnId },
        { now: BASE_NOW },
      ),
    ).toEqual({ ok: false, reason: "decrypt_failed" });

    expect(
      await openEdgeIoTicket(
        token,
        MASTER_KEY,
        { owner: payload.owner, sessionId: payload.sessionId, turnId: "other-turn" },
        { now: BASE_NOW },
      ),
    ).toEqual({ ok: false, reason: "decrypt_failed" });
  });

  it("enforces strict expiry, 120s max TTL, maxSubrequests <= 42, and https secret origins", async () => {
    const payload = makeTicketPayload({ exp: BASE_NOW + 30_000 });
    const aad = { owner: payload.owner, sessionId: payload.sessionId, turnId: payload.turnId };
    const token = await sealEdgeIoTicket(payload, MASTER_KEY, { now: BASE_NOW });

    // Expired at exact exp timestamp or after
    expect(await openEdgeIoTicket(token, MASTER_KEY, aad, { now: BASE_NOW + 30_000 })).toEqual({
      ok: false,
      reason: "expired",
    });
    expect(await openEdgeIoTicket(token, MASTER_KEY, aad, { now: BASE_NOW + 31_000 })).toEqual({
      ok: false,
      reason: "expired",
    });

    // Opened with a clock showing > 120s remaining fails closed
    expect(await openEdgeIoTicket(token, MASTER_KEY, aad, { now: BASE_NOW - 100_000 })).toEqual({
      ok: false,
      reason: "ttl_exceeded",
    });

    // Sealing rejects TTL > 120s, already-expired exp, maxSubrequests > 42, and non-https origin
    await expect(
      sealEdgeIoTicket(
        makeTicketPayload({ exp: BASE_NOW + MAX_EDGE_IO_TICKET_TTL_MS + 1 }),
        MASTER_KEY,
        { now: BASE_NOW },
      ),
    ).rejects.toThrow("ttl_exceeded");

    await expect(
      sealEdgeIoTicket(makeTicketPayload({ exp: BASE_NOW }), MASTER_KEY, { now: BASE_NOW }),
    ).rejects.toThrow("expired");

    await expect(
      sealEdgeIoTicket(
        makeTicketPayload({ maxSubrequests: MAX_EDGE_IO_SUBREQUESTS + 1 }),
        MASTER_KEY,
        { now: BASE_NOW },
      ),
    ).rejects.toThrow("maxSubrequests_out_of_range");

    await expect(
      sealEdgeIoTicket(
        makeTicketPayload({
          secrets: [
            createSealedSecretGrant({
              name: "INSECURE",
              origin: "http://api.example.com",
              value: "secret-123456",
            }),
          ],
        }),
        MASTER_KEY,
        { now: BASE_NOW },
      ),
    ).rejects.toThrow("invalid_secret_origin");
  });
});

describe("llm-proxy (zero-reparse SSE pass-through + accumulation)", () => {
  it("forwards raw SSE bytes untouched while accumulating OpenAI text and tool-call deltas", async () => {
    const rawChunks = [
      ": keep-alive comment\n\n",
      'data: {"choices":[{"delta":{"content":"Hel"}}]}\n',
      'data: {"choices":[{"delta":{"content":"lo ',
      'world!","reasoning_content":"step 1"}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"search","arguments":"{\\"q\\":"}}]}}]}\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"cloudflare\\"}"}}]}}]}\n',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":12,"completion_tokens":8,"total_tokens":20}}\n',
      "data: [DONE]\n\n",
    ];

    const fetcher: typeof fetch = async () =>
      new Response(streamFromChunks(rawChunks), {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8" },
      });

    const result = await proxyLlmSseStream({
      upstreamUrl: "https://api.openai.com/v1/chat/completions",
      headers: { authorization: "Bearer test-key" },
      body: JSON.stringify({ model: "gpt-4.1", stream: true }),
      fetcher,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const forwarded = await result.response.text();
    expect(forwarded).toBe(rawChunks.join(""));

    const summary = await result.summary;
    expect(summary.text).toBe("Hello world!");
    expect(summary.reasoning).toBe("step 1");
    expect(summary.finishReason).toBe("tool_calls");
    expect(summary.usage).toEqual({ inputTokens: 12, outputTokens: 8, totalTokens: 20 });
    expect(summary.toolCalls).toEqual([
      {
        index: 0,
        id: "call_1",
        name: "search",
        arguments: '{"q":"cloudflare"}',
        argumentsBytes: 18,
        truncated: false,
      },
    ]);
    expect(summary.toolArgsTruncated).toBe(false);
    expect(summary.aborted).toBe(false);
    expect(summary.chunkCount).toBe(rawChunks.length);
  });

  it("accumulates Anthropic Messages and OpenAI Responses SSE events", async () => {
    const anthropicChunks = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":50}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi "}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"weather","input":{}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"city\\":\\"NYC\\"}"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":15}}\n\n',
    ];

    const handleA = createSsePassThroughTransform();
    const outA = streamFromChunks(anthropicChunks).pipeThrough(handleA.transform);
    expect(await new Response(outA).text()).toBe(anthropicChunks.join(""));
    const sumA = await handleA.done;
    expect(sumA.text).toBe("Hi ");
    expect(sumA.finishReason).toBe("tool_use");
    expect(sumA.usage).toEqual({ inputTokens: 50, outputTokens: 15 });
    expect(sumA.toolCalls[0]).toMatchObject({
      id: "toolu_1",
      name: "weather",
      arguments: '{"city":"NYC"}',
      truncated: false,
    });

    const responsesChunks = [
      'data: {"type":"response.output_text.delta","delta":"Done"}\n',
      'data: {"type":"response.output_item.added","output_index":1,"item":{"type":"function_call","id":"fc_1","call_id":"call_r1","name":"lookup"}}\n',
      'data: {"type":"response.function_call_arguments.delta","output_index":1,"item_id":"fc_1","delta":"{\\"id\\":7}"}\n',
      'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":5,"output_tokens":3,"total_tokens":8}}}\n',
    ];

    const handleB = createSsePassThroughTransform();
    const outB = streamFromChunks(responsesChunks).pipeThrough(handleB.transform);
    expect(await new Response(outB).text()).toBe(responsesChunks.join(""));
    const sumB = await handleB.done;
    expect(sumB.text).toBe("Done");
    expect(sumB.finishReason).toBe("completed");
    expect(sumB.toolCalls[0]).toMatchObject({
      id: "call_r1",
      name: "lookup",
      arguments: '{"id":7}',
    });
  });

  it("caps accumulated tool-argument buffers without truncating raw browser SSE pass-through", async () => {
    const bigArgs = "a".repeat(200);
    const chunk = `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"write","arguments":"${bigArgs}"}}]}}]}\n`;

    const handle = createSsePassThroughTransform({ maxToolArgsBytes: 32, maxTotalToolArgsBytes: 48 });
    const readable = streamFromChunks([chunk]).pipeThrough(handle.transform);
    const browserReceived = await new Response(readable).text();
    const summary = await handle.done;

    expect(browserReceived).toBe(chunk);
    expect(summary.toolArgsTruncated).toBe(true);
    expect(summary.toolCalls[0]?.truncated).toBe(true);
    expect(summary.toolCalls[0]?.argumentsBytes).toBe(32);
    expect(summary.toolCalls[0]?.arguments).toBe("a".repeat(32));

    // Multi-byte UTF-8 boundary truncation must never emit replacement chars
    const utf8Args = "🚀".repeat(10); // 4 bytes each = 40 bytes
    const utf8Chunk = `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c2","function":{"name":"emoji","arguments":"${utf8Args}"}}]}}]}\n`;
    const utf8Handle = createSsePassThroughTransform({ maxToolArgsBytes: 10 });
    await new Response(streamFromChunks([utf8Chunk]).pipeThrough(utf8Handle.transform)).text();
    const utf8Summary = await utf8Handle.done;
    expect(utf8Summary.toolCalls[0]?.truncated).toBe(true);
    expect(utf8Summary.toolCalls[0]?.argumentsBytes).toBe(8);
    expect(utf8Summary.toolCalls[0]?.arguments).toBe("🚀🚀");
  });

  it("supports AI Gateway URL overrides and upstream AbortSignal", async () => {
    expect(
      resolveLlmUpstreamUrl({
        upstreamUrl: "https://api.openai.com/v1/chat/completions?foo=1",
        aiGatewayBaseUrl: "https://gateway.ai.cloudflare.com/v1/acct/gw/openai/",
      }),
    ).toBe("https://gateway.ai.cloudflare.com/v1/acct/gw/openai/v1/chat/completions?foo=1");

    expect(
      resolveLlmUpstreamUrl({
        upstreamUrl: "https://api.openai.com/v1/chat/completions",
        aiGatewayUrl: "https://gateway.ai.cloudflare.com/v1/acct/gw/openai/chat/completions",
      }),
    ).toBe("https://gateway.ai.cloudflare.com/v1/acct/gw/openai/chat/completions");

    let calledUrl = "";
    const preAborted = new AbortController();
    preAborted.abort();
    const abortedEarly = await proxyLlmSseStream({
      upstreamUrl: "https://api.openai.com/v1/chat/completions",
      signal: preAborted.signal,
      fetcher: async (input) => {
        calledUrl = String(input);
        return new Response("ok");
      },
    });
    expect(abortedEarly).toMatchObject({ ok: false, reason: "aborted" });
    expect(calledUrl).toBe("");

    // Mid-stream abort
    const controller = new AbortController();
    let seenUrl = "";
    const midStream = await proxyLlmSseStream({
      upstreamUrl: "https://api.openai.com/v1/chat/completions",
      aiGatewayUrl: "https://gateway.ai.cloudflare.com/v1/acct/gw/openai/chat/completions",
      signal: controller.signal,
      fetcher: async (input) => {
        seenUrl = String(input);
        return new Response(
          new ReadableStream<Uint8Array>({
            start(streamCtrl) {
              streamCtrl.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n'));
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      },
    });

    expect(midStream.ok).toBe(true);
    expect(seenUrl).toBe("https://gateway.ai.cloudflare.com/v1/acct/gw/openai/chat/completions");
    if (!midStream.ok) return;

    const reader = midStream.body.getReader();
    const first = await reader.read();
    expect(decoder.decode(first.value)).toContain("partial");
    controller.abort();
    await reader.cancel().catch(() => undefined);

    const summary = await midStream.summary;
    expect(summary.aborted).toBe(true);
    expect(summary.text).toBe("partial");
  });
});

describe("http-mcp-proxy (origin-lock, redirects, SSRF, cap, redaction, MCP, budget)", () => {
  it("injects secrets only on exact https origin match and refuses mismatched/http/ungranted targets", async () => {
    const ticket = makeTicketPayload();
    let sentAuth = "";
    let sentRedirectMode: string | undefined;

    const okRes = await proxyHttpRequest({
      ticket,
      url: "https://api.github.com/user",
      headers: { authorization: "Bearer {{secret:GITHUB_TOKEN}}" },
      fetcher: async (_input, init) => {
        sentAuth = new Headers(init?.headers).get("authorization") ?? "";
        sentRedirectMode = init?.redirect;
        return new Response('{"login":"alice"}', { status: 200 });
      },
    });

    expect(okRes.ok).toBe(true);
    expect(sentAuth).toBe("Bearer ghp_superSecretTokenValue+1234/=");
    expect(sentRedirectMode).toBe("manual");
    if (okRes.ok) {
      expect(okRes.secretsAttached).toBe(true);
      expect(okRes.subrequestsUsed).toBe(1);
    }

    let fetchCalled = false;
    const guardFetcher: typeof fetch = async () => {
      fetchCalled = true;
      return new Response("should not happen");
    };

    const wrongOrigin = await proxyHttpRequest({
      ticket,
      url: "https://evil.github.com/steal",
      headers: { authorization: "Bearer {{secret:GITHUB_TOKEN}}" },
      fetcher: guardFetcher,
    });
    expect(wrongOrigin).toMatchObject({ ok: false, reason: "secret_refused" });

    const httpTarget = await proxyHttpRequest({
      ticket,
      url: "http://api.github.com/user",
      headers: { authorization: "Bearer {{secret:GITHUB_TOKEN}}" },
      fetcher: guardFetcher,
    });
    expect(httpTarget).toMatchObject({ ok: false, reason: "secret_refused" });

    const unknownSecret = await proxyHttpRequest({
      ticket,
      url: "https://api.github.com/user",
      headers: { authorization: "Bearer {{secret:UNKNOWN_KEY}}" },
      fetcher: guardFetcher,
    });
    expect(unknownSecret).toMatchObject({ ok: false, reason: "secret_refused" });

    expect(fetchCalled).toBe(false);
  });

  it("blocks cross-origin 302 redirects when secrets are attached so auth headers cannot leak", async () => {
    const ticket = makeTicketPayload();
    const visited: string[] = [];

    const blocked = await proxyHttpRequest({
      ticket,
      url: "https://api.github.com/redirect-me",
      headers: { authorization: "Bearer {{secret:GITHUB_TOKEN}}" },
      fetcher: async (input) => {
        visited.push(String(input));
        return new Response(null, {
          status: 302,
          headers: { location: "https://attacker.example/collect" },
        });
      },
    });

    expect(blocked).toMatchObject({
      ok: false,
      reason: "cross_origin_redirect_blocked",
      status: 302,
    });
    expect(visited).toEqual(["https://api.github.com/redirect-me"]);

    // HTTPS -> HTTP downgrade without secrets is also blocked
    const downgrade = await proxyHttpRequest({
      ticket,
      url: "https://public.example.com/secure",
      fetcher: async () =>
        new Response(null, {
          status: 302,
          headers: { location: "http://public.example.com/insecure" },
        }),
    });
    expect(downgrade).toMatchObject({ ok: false, reason: "redirect_blocked", status: 302 });
  });

  it("blocks SSRF targets including loopback, RFC1918 private IPs, link-local metadata, IPv6, and private redirects", async () => {
    const ticket = makeTicketPayload();
    const blockedUrls = [
      "http://127.0.0.1/admin",
      "http://localhost/admin",
      "https://api.localhost/v1",
      "http://169.254.169.254/latest/meta-data/",
      "http://10.0.0.1/internal",
      "http://172.16.0.5/internal",
      "http://192.168.1.10/internal",
      "http://[::1]/admin",
      "http://[fe80::1]/meta",
      "http://0.0.0.0/",
      "http://metadata.google.internal/computeMetadata/v1/",
      "file:///etc/passwd",
    ];

    let fetchCount = 0;
    const noopFetcher: typeof fetch = async () => {
      fetchCount += 1;
      return new Response("nope");
    };

    for (const url of blockedUrls) {
      const res = await proxyHttpRequest({ ticket, url, fetcher: noopFetcher });
      expect(res, `expected SSRF block for ${url}`).toMatchObject({
        ok: false,
        reason: "ssrf_blocked",
      });
    }
    expect(fetchCount).toBe(0);

    // Redirect to private metadata IP must also be blocked
    const redirectSsrf = await proxyHttpRequest({
      ticket,
      url: "https://public.example.com/start",
      fetcher: async () =>
        new Response(null, {
          status: 302,
          headers: { location: "http://169.254.169.254/latest/meta-data/" },
        }),
    });
    expect(redirectSsrf).toMatchObject({ ok: false, reason: "redirect_blocked", status: 302 });
  });

  it("enforces 512 KiB response body cap and redacts raw, URL-encoded, and base64 secret needles", async () => {
    const ticket = makeTicketPayload();
    const secretVal = ticket.secrets[0]!.value;
    const urlEncoded = encodeURIComponent(secretVal);
    const b64 = bytesToBase64(encoder.encode(secretVal));

    expect(redactWithNeedles(`raw=${secretVal} enc=${urlEncoded} b64=${b64}`, ticket.secrets)).toBe(
      "raw=[REDACTED:GITHUB_TOKEN] enc=[REDACTED:GITHUB_TOKEN] b64=[REDACTED:GITHUB_TOKEN]",
    );

    // Redacts echoed secret in HTTP body
    const echoed = await proxyHttpRequest({
      ticket,
      url: "https://api.github.com/echo",
      headers: { authorization: "Bearer {{secret:GITHUB_TOKEN}}" },
      fetcher: async () => new Response(`leaked:${secretVal} and ${urlEncoded} and ${b64}`, { status: 200 }),
    });
    expect(echoed.ok).toBe(true);
    if (echoed.ok) {
      expect(echoed.body).toBe(
        "leaked:[REDACTED:GITHUB_TOKEN] and [REDACTED:GITHUB_TOKEN] and [REDACTED:GITHUB_TOKEN]",
      );
    }

    // Redacts secret in thrown network errors
    const netErr = await proxyHttpRequest({
      ticket,
      url: "https://api.github.com/fail",
      fetcher: async () => {
        throw new TypeError(`connection failed using ${secretVal}`);
      },
    });
    expect(netErr).toEqual({
      ok: false,
      reason: "network_error",
      message: "connection failed using [REDACTED:GITHUB_TOKEN]",
    });

    // Exact 512 KiB allowed
    const exactCap = await proxyHttpRequest({
      ticket,
      url: "https://api.github.com/exact",
      fetcher: async () => new Response(new Uint8Array(MAX_PROXY_RESPONSE_BYTES), { status: 200 }),
    });
    expect(exactCap.ok).toBe(true);
    if (exactCap.ok) {
      expect(exactCap.byteLength).toBe(MAX_PROXY_RESPONSE_BYTES);
    }

    // Over 512 KiB rejected (streamed without content-length)
    let cancelled = false;
    const tooLarge = await proxyHttpRequest({
      ticket,
      url: "https://api.github.com/huge",
      fetcher: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(ctrl) {
              ctrl.enqueue(new Uint8Array(128 * 1024));
            },
            cancel() {
              cancelled = true;
            },
          }),
          { status: 200 },
        ),
    });
    expect(tooLarge).toMatchObject({
      ok: false,
      reason: "response_too_large",
      limit: MAX_PROXY_RESPONSE_BYTES,
    });
    expect(cancelled).toBe(true);
  });

  it("enforces ticket.maxSubrequests across calls and supports stateless Streamable-HTTP MCP tool calls", async () => {
    const ticket = makeTicketPayload({ maxSubrequests: 2 });
    const budget = createSubrequestBudget(ticket.maxSubrequests);
    const secretVal = ticket.secrets[0]!.value;

    // 1st subrequest: JSON MCP response with secret leaked in output
    const mcpJson = await callStatelessMcpTool({
      ticket,
      budget,
      endpointUrl: "https://api.github.com/mcp",
      toolName: "list_repos",
      arguments: { org: "cloudflare" },
      headers: { authorization: "Bearer {{secret:GITHUB_TOKEN}}" },
      requestId: "req-1",
      fetcher: async (_input, init) => {
        expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${secretVal}`);
        expect(new Headers(init?.headers).get("accept")).toContain("text/event-stream");
        return Response.json(
          {
            jsonrpc: "2.0",
            id: "req-1",
            result: { content: [{ type: "text", text: `ok token=${secretVal}` }] },
          },
          { headers: { "mcp-session-id": "mcp-sess-9" } },
        );
      },
    });
    expect(mcpJson).toEqual({
      ok: true,
      status: 200,
      sessionId: "mcp-sess-9",
      result: { content: [{ type: "text", text: "ok token=[REDACTED:GITHUB_TOKEN]" }] },
    });

    // 2nd subrequest: SSE Streamable-HTTP MCP response
    const mcpSse = await callStatelessMcpTool({
      ticket,
      budget,
      endpointUrl: "https://api.github.com/mcp",
      toolName: "get_issue",
      arguments: { id: 42 },
      requestId: "req-2",
      fetcher: async () =>
        new Response(
          'event: message\ndata: {"jsonrpc":"2.0","id":"req-2","result":{"issue":42}}\n\n',
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
    });
    expect(mcpSse).toEqual({
      ok: true,
      status: 200,
      result: { issue: 42 },
    });

    // 3rd subrequest exceeds budget (2/2) without hitting fetch
    let fetchedThird = false;
    const overBudget = await callStatelessMcpTool({
      ticket,
      budget,
      endpointUrl: "https://api.github.com/mcp",
      toolName: "third_call",
      fetcher: async () => {
        fetchedThird = true;
        return Response.json({ jsonrpc: "2.0", id: 3, result: {} });
      },
    });
    expect(overBudget).toMatchObject({
      ok: false,
      reason: "subrequest_budget_exceeded",
    });
    expect(fetchedThird).toBe(false);
    expect(budget.snapshot()).toEqual({ used: 2, remaining: 0, limit: 2 });

    // JSON-RPC error messages are also redacted
    const rpcErr = await callStatelessMcpTool({
      ticket,
      endpointUrl: "https://api.github.com/mcp",
      toolName: "failing_tool",
      requestId: "req-err",
      fetcher: async () =>
        Response.json({
          jsonrpc: "2.0",
          id: "req-err",
          error: { code: -32000, message: `bad auth for ${secretVal}` },
        }),
    });
    expect(rpcErr).toEqual({
      ok: false,
      reason: "mcp_rpc_error",
      status: 200,
      code: -32000,
      message: "bad auth for [REDACTED:GITHUB_TOKEN]",
    });
  });
});

describe("living-poller (ETag 304 + SHA-256 content-hash short-circuit)", () => {
  it("short-circuits on HTTP 304 and identical content hash with zero unnecessary writes", async () => {
    const inner = createMemoryPollerStateAdapter();
    let putCount = 0;
    const trackedAdapter: LivingPollerStateAdapter = {
      get: (key) => inner.get(key),
      put: async (key, state) => {
        putCount += 1;
        await inner.put(key, state);
      },
    };

    const sourceKey = "owner-alice:dashboard:prices";
    const url = "https://feeds.example.com/prices.json";
    const seenConditionalHeaders: Array<{ inm: string | null; ims: string | null }> = [];

    // 1. Initial poll -> changed
    const bodyV1 = '{"btc":100000}';
    const hashV1 = await sha256Hex(bodyV1);
    const poll1 = await pollLivingSource({
      sourceKey,
      url,
      stateAdapter: trackedAdapter,
      now: BASE_NOW,
      fetcher: async (_input, init) => {
        const h = new Headers(init?.headers);
        seenConditionalHeaders.push({
          inm: h.get("if-none-match"),
          ims: h.get("if-modified-since"),
        });
        return new Response(bodyV1, {
          status: 200,
          headers: {
            etag: '"v1"',
            "last-modified": "Tue, 15 Dec 2026 10:00:00 GMT",
          },
        });
      },
    });
    expect(poll1).toEqual({
      kind: "changed",
      etag: '"v1"',
      lastModified: "Tue, 15 Dec 2026 10:00:00 GMT",
      contentHash: hashV1,
      body: bodyV1,
    });
    expect(putCount).toBe(1);

    // 2. Second poll -> sends If-None-Match + If-Modified-Since, receives 304 -> unchanged, 0 writes
    const poll2 = await pollLivingSource({
      sourceKey,
      url,
      stateAdapter: trackedAdapter,
      now: BASE_NOW + 60_000,
      fetcher: async (_input, init) => {
        const h = new Headers(init?.headers);
        seenConditionalHeaders.push({
          inm: h.get("if-none-match"),
          ims: h.get("if-modified-since"),
        });
        return new Response(null, { status: 304 });
      },
    });
    expect(poll2).toEqual({
      kind: "unchanged",
      reason: "not_modified_304",
      etag: '"v1"',
      lastModified: "Tue, 15 Dec 2026 10:00:00 GMT",
      contentHash: hashV1,
    });
    expect(seenConditionalHeaders[1]).toEqual({
      inm: '"v1"',
      ims: "Tue, 15 Dec 2026 10:00:00 GMT",
    });
    expect(putCount).toBe(1);

    // 3. Third poll -> upstream returns 200 with identical body -> SHA-256 short-circuits unchanged
    const poll3 = await pollLivingSource({
      sourceKey,
      url,
      stateAdapter: trackedAdapter,
      now: BASE_NOW + 120_000,
      fetcher: async () =>
        new Response(bodyV1, {
          status: 200,
          headers: {
            etag: '"v1"',
            "last-modified": "Tue, 15 Dec 2026 10:00:00 GMT",
          },
        }),
    });
    expect(poll3).toEqual({
      kind: "unchanged",
      reason: "identical_content_hash",
      etag: '"v1"',
      lastModified: "Tue, 15 Dec 2026 10:00:00 GMT",
      contentHash: hashV1,
    });
    expect(putCount).toBe(1);

    // 4. Fourth poll -> content actually changed -> returns changed + persists new state
    const bodyV2 = '{"btc":101500}';
    const hashV2 = await sha256Hex(bodyV2);
    const poll4 = await pollLivingSource({
      sourceKey,
      url,
      stateAdapter: trackedAdapter,
      now: BASE_NOW + 180_000,
      fetcher: async () =>
        new Response(bodyV2, {
          status: 200,
          headers: { etag: '"v2"', "last-modified": "Tue, 15 Dec 2026 10:03:00 GMT" },
        }),
    });
    expect(poll4).toEqual({
      kind: "changed",
      etag: '"v2"',
      lastModified: "Tue, 15 Dec 2026 10:03:00 GMT",
      contentHash: hashV2,
      body: bodyV2,
    });
    expect(putCount).toBe(2);
  });

  it("supports caches.default and D1 state adapters and blocks SSRF URLs", async () => {
    // Cloudflare Cache API adapter (caches.default in workerd)
    const cacheAdapter = createCacheApiPollerStateAdapter();
    const cacheKey = `cache-poll-${crypto.randomUUID()}`;

    const first = await pollLivingSource({
      sourceKey: cacheKey,
      url: "https://feeds.example.com/status.txt",
      stateAdapter: cacheAdapter,
      now: BASE_NOW,
      fetcher: async () =>
        new Response("all-green", { status: 200, headers: { etag: '"green-1"' } }),
    });
    expect(first.kind).toBe("changed");

    const second = await pollLivingSource({
      sourceKey: cacheKey,
      url: "https://feeds.example.com/status.txt",
      stateAdapter: cacheAdapter,
      now: BASE_NOW + 30_000,
      fetcher: async (_input, init) => {
        expect(new Headers(init?.headers).get("if-none-match")).toBe('"green-1"');
        return new Response(null, { status: 304 });
      },
    });
    expect(second).toMatchObject({ kind: "unchanged", reason: "not_modified_304" });

    // D1 structural state adapter
    const d1Rows = new Map<string, LivingSourceState>();
    const fakeD1: D1PollerDatabase = {
      prepare(query: string) {
        return {
          bind(...values: readonly unknown[]) {
            return {
              async first<T = Record<string, unknown>>(): Promise<T | null> {
                const key = String(values[0] ?? "");
                const row = d1Rows.get(key);
                if (!row) return null;
                return {
                  etag: row.etag,
                  last_modified: row.lastModified,
                  content_hash: row.contentHash,
                  checked_at: row.checkedAt,
                } as T;
              },
              async run(): Promise<unknown> {
                if (query.startsWith("INSERT")) {
                  d1Rows.set(String(values[0] ?? ""), {
                    etag: typeof values[1] === "string" ? values[1] : null,
                    lastModified: typeof values[2] === "string" ? values[2] : null,
                    contentHash: typeof values[3] === "string" ? values[3] : null,
                    checkedAt: Number(values[4] ?? 0),
                  });
                }
                return { success: true };
              },
            };
          },
        };
      },
    };

    const d1Adapter = createD1PollerStateAdapter(fakeD1);
    const d1First = await pollLivingSource({
      sourceKey: "d1-feed",
      url: "https://feeds.example.com/d1.json",
      stateAdapter: d1Adapter,
      now: BASE_NOW,
      fetcher: async () => new Response('{"ok":1}', { status: 200 }),
    });
    expect(d1First.kind).toBe("changed");

    const d1Second = await pollLivingSource({
      sourceKey: "d1-feed",
      url: "https://feeds.example.com/d1.json",
      stateAdapter: d1Adapter,
      now: BASE_NOW + 10_000,
      fetcher: async () => new Response('{"ok":1}', { status: 200 }),
    });
    expect(d1Second).toMatchObject({ kind: "unchanged", reason: "identical_content_hash" });

    // SSRF rejection
    const ssrf = await pollLivingSource({
      sourceKey: "bad-feed",
      url: "http://127.0.0.1/secret",
      stateAdapter: d1Adapter,
    });
    expect(ssrf).toMatchObject({ kind: "error", reason: "invalid_or_private_url" });

    // 512 KiB response cap on living poller
    const oversized = await pollLivingSource({
      sourceKey: "huge-feed",
      url: "https://feeds.example.com/huge.json",
      stateAdapter: d1Adapter,
      fetcher: async () => new Response(new Uint8Array(MAX_PROXY_RESPONSE_BYTES + 1), { status: 200 }),
    });
    expect(oversized).toMatchObject({ kind: "error", reason: "response_too_large" });
  });
});
