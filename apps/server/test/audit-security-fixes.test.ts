import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../src/lib/crypto.js";
import { createSealedSecretGrant, type EdgeIoTicketPayload } from "../src/edge/io-ticket.js";
import {
  createSsePassThroughTransform,
  proxyLlmSseStream,
} from "../src/edge/llm-proxy.js";
import {
  callStatelessMcpTool,
  proxyHttpRequest,
} from "../src/edge/http-mcp-proxy.js";
import { Vault } from "../src/storage/Vault.js";
import {
  extractDeliveryId,
  signHmacSha256,
  verifyWebhookAuth,
} from "../src/security/webhook-auth.js";
import { withCors } from "../src/security/cors.js";
import type { TockDO } from "../src/do/index.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";
import { makeDomainRuntime, testSeed } from "./support/domain.js";

const testEnv = env as unknown as Env;
const encoder = new TextEncoder();
const TOKEN = "ghp_secretvalue123456";

function makeTicket(overrides: Partial<EdgeIoTicketPayload> = {}): EdgeIoTicketPayload {
  return {
    v: 1,
    jti: "jti-security-fixes",
    owner: "owner-security-fixes",
    sessionId: "session-security-fixes",
    turnId: "turn-security-fixes",
    exp: Date.now() + 60_000,
    maxSubrequests: 10,
    secrets: [
      createSealedSecretGrant({
        name: "TOKEN",
        origin: "https://api.github.com",
        value: TOKEN,
      }),
    ],
    ...overrides,
  };
}

function streamFromChunks(chunks: readonly string[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

describe("audit security and edge-proxy fixes", () => {
  it("refuses every upstream LLM 3xx redirect in manual redirect mode without leaking credentials", async () => {
    for (const status of [301, 302, 303, 307, 308]) {
      const seen: Array<{ url: string; redirect: string | undefined; apiKey: string | null; googKey: string | null }> = [];
      const result = await proxyLlmSseStream({
        upstreamUrl: "https://api.openai.com/v1/chat/completions",
        headers: { "x-api-key": "sk-secret-key", "x-goog-api-key": "gemini-secret-key" },
        body: "{}",
        fetcher: async (input, init) => {
          const headers = new Headers(init?.headers);
          seen.push({
            url: String(input),
            redirect: init?.redirect,
            apiKey: headers.get("x-api-key"),
            googKey: headers.get("x-goog-api-key"),
          });
          return new Response(null, {
            status,
            headers: { location: "https://attacker.example/steal" },
          });
        },
      });
      expect(result).toEqual({
        ok: false,
        reason: "redirect_blocked",
        status,
        message: "Upstream LLM redirect refused to protect credentials",
        upstreamUrl: "https://api.openai.com/v1/chat/completions",
      });
      expect(seen).toEqual([
        {
          url: "https://api.openai.com/v1/chat/completions",
          redirect: "manual",
          apiKey: "sk-secret-key",
          googKey: "gemini-secret-key",
        },
      ]);
    }
  });

  it("joins multi-line SSE data events and parses Gemini and Responses reasoning chunks", async () => {
    const multiLine = createSsePassThroughTransform();
    const multiLineChunks = [
      'data: {"choices":[{"delta":\n',
      'data: {"content":"joined-text"}}]}\n\n',
    ];
    const forwarded = await new Response(
      streamFromChunks(multiLineChunks).pipeThrough(multiLine.transform),
    ).text();
    expect(forwarded).toBe(multiLineChunks.join(""));
    const multiLineSummary = await multiLine.done;
    expect(multiLineSummary.text).toBe("joined-text");
    expect(multiLineSummary.dataEvents).toBe(1);

    const gemini = createSsePassThroughTransform();
    const geminiChunks = [
      'data: {"candidates":[{"content":{"parts":[{"text":"Gem"}],"role":"model"}}]}\n\n',
      'data: {"candidates":[{"content":{"parts":[{"text":"ini"}],"role":"model"},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":9,"candidatesTokenCount":4,"totalTokenCount":13}}\n\n',
    ];
    await new Response(streamFromChunks(geminiChunks).pipeThrough(gemini.transform)).text();
    const geminiSummary = await gemini.done;
    expect(geminiSummary.text).toBe("Gemini");
    expect(geminiSummary.finishReason).toBe("STOP");
    expect(geminiSummary.usage).toEqual({ inputTokens: 9, outputTokens: 4, totalTokens: 13 });

    const reasoning = createSsePassThroughTransform();
    const reasoningChunks = [
      'data: {"type":"response.reasoning_summary_text.delta","delta":"plan "}\n\n',
      'data: {"type":"response.reasoning_text.delta","delta":"steps"}\n\n',
    ];
    await new Response(streamFromChunks(reasoningChunks).pipeThrough(reasoning.transform)).text();
    const reasoningSummary = await reasoning.done;
    expect(reasoningSummary.reasoning).toBe("plan steps");
    expect(reasoningSummary.text).toBe("");
    expect(reasoningSummary.dataEvents).toBe(2);
  });

  it("redacts ticket secrets from returned URLs, response header names and values, and MCP session ids", async () => {
    const ticket = makeTicket();
    const url = `https://api.github.com/data?token=${TOKEN}`;
    const headers = new Headers();
    headers.set(`x-${TOKEN}`, `leaked=${TOKEN}`);
    const proxied = await proxyHttpRequest({
      ticket,
      url,
      fetcher: async () => new Response("ok", { status: 200, headers }),
    });
    expect(proxied.ok).toBe(true);
    if (!proxied.ok) return;
    expect(proxied.url).toBe("https://api.github.com/data?token=[REDACTED:TOKEN]");
    expect(proxied.headers["x-[REDACTED:TOKEN]"]).toBe("leaked=[REDACTED:TOKEN]");
    expect(proxied.url).not.toContain(TOKEN);
    expect(JSON.stringify(proxied.headers)).not.toContain(TOKEN);

    const mcp = await callStatelessMcpTool({
      ticket,
      endpointUrl: "https://api.github.com/mcp",
      toolName: "echo",
      requestId: "req-redact",
      fetcher: async () =>
        Response.json(
          {
            jsonrpc: "2.0",
            id: "req-redact",
            result: { echoed: TOKEN },
          },
          { headers: { "mcp-session-id": `session-${TOKEN}` } },
        ),
    });
    expect(mcp).toEqual({
      ok: true,
      status: 200,
      sessionId: "session-[REDACTED:TOKEN]",
      result: { echoed: "[REDACTED:TOKEN]" },
    });
  });

  it("redacts prefix-overlapping Vault secrets longest-first without leaking suffixes", async () => {
    const stub = testEnv.TOCK_DO.get(
      testEnv.TOCK_DO.idFromName(`vault-overlap-${crypto.randomUUID()}`),
    ) as DurableObjectStub<TockDO>;
    await runInDurableObject(stub, async (_instance, state) => {
      const domain = makeDomainRuntime(testSeed({ ctx: state, env: testEnv }));
      const vault = domain.runSync(Vault);
      await domain.runPromise(
        vault.set("A_SHORT", "abcdef", "", "", "https://api.example.test"),
      );
      await domain.runPromise(
        vault.set("Z_LONG", "abcdef1234567890", "", "", "https://api.example.test"),
      );
      const redacted = await domain.runPromise(
        vault.redact("short=abcdef long=abcdef1234567890"),
      );
      expect(redacted).toBe(
        "short=[REDACTED:A_SHORT] long=[REDACTED:Z_LONG]",
      );
      expect(redacted).not.toContain("1234567890");
    });
  });

  it("enforces Standard Webhooks timestamp tolerance and signed webhook-id dedupe priority", async () => {
    const secret = "standard-webhook-secret-value-123456";
    const body = "event-payload";
    const rawBody = encoder.encode(body);
    const now = Math.floor(Date.now() / 1000);
    const sign = async (id: string, timestamp: string) =>
      `v1,${await signHmacSha256(secret, `${id}.${timestamp}.${body}`, "base64")}`;

    const currentTs = String(now);
    expect(
      await verifyWebhookAuth({
        secret,
        rawBody,
        headers: {
          "webhook-id": "wh-current",
          "webhook-timestamp": currentTs,
          "webhook-signature": await sign("wh-current", currentTs),
        },
      }),
    ).toEqual({ ok: true, method: "hmac" });

    for (const staleTs of [String(now - 600), String(now + 600)]) {
      expect(
        await verifyWebhookAuth({
          secret,
          rawBody,
          headers: {
            "webhook-id": "wh-stale",
            "webhook-timestamp": staleTs,
            "webhook-signature": await sign("wh-stale", staleTs),
          },
        }),
      ).toEqual({ ok: false, reason: "invalid_webhook_signature" });
    }

    const numericTs = String(now);
    expect(
      await verifyWebhookAuth({
        secret,
        rawBody,
        headers: {
          "webhook-id": "wh-missing-ts",
          "webhook-signature": await sign("wh-missing-ts", numericTs),
        },
      }),
    ).toEqual({ ok: false, reason: "invalid_webhook_signature" });

    expect(
      await verifyWebhookAuth({
        secret,
        rawBody,
        headers: {
          "webhook-id": "wh-non-numeric",
          "webhook-timestamp": "not-a-number",
          "webhook-signature": await sign("wh-non-numeric", "not-a-number"),
        },
      }),
    ).toEqual({ ok: false, reason: "invalid_webhook_signature" });

    const bodyHash = `sha256:${await sha256Hex(rawBody)}`;
    expect(
      await extractDeliveryId(
        new Headers({
          "webhook-id": "wh-signed-id",
          "webhook-signature": "v1,abc",
          "x-github-delivery": "forged-delivery",
        }),
        rawBody,
      ),
    ).toBe("wh-signed-id");
    expect(
      await extractDeliveryId(
        new Headers({
          "webhook-signature": "v1,abc",
          "x-github-delivery": "forged-delivery",
        }),
        rawBody,
      ),
    ).toBe(bodyHash);
    expect(
      await extractDeliveryId(new Headers({ "x-github-delivery": "gh-legit" }), rawBody),
    ).toBe("gh-legit");
  });

  it("exposes edge stream lease headers through CORS", () => {
    const request = new Request("https://kiko.local/api/status", {
      headers: { origin: "https://app.kiko.works" },
    });
    const response = withCors(
      request,
      { ALLOWED_ORIGINS: "https://app.kiko.works" } as Env,
      new Response("ok"),
    );
    const exposed = response.headers.get("access-control-expose-headers") ?? "";
    for (const header of [
      "server-timing",
      "retry-after",
      "x-kiko-lease-id",
      "x-kiko-turn-id",
      "x-kiko-edge-stream",
    ]) {
      expect(exposed).toContain(header);
    }
  });
});
