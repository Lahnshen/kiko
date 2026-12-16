import { describe, expect, it } from "vitest";
import {
  CLOUDFLARE_MAX_CONCURRENT_FETCHES,
  createFetchLimiter,
} from "../src/edge/fetch-limiter.js";
import { proxyLlmSseStream } from "../src/edge/llm-proxy.js";

const encoder = new TextEncoder();

describe("FetchLimiter", () => {
  it("enforces the default 6-slot concurrency cap and queues overflow", async () => {
    expect(CLOUDFLARE_MAX_CONCURRENT_FETCHES).toBe(6);
    const limiter = createFetchLimiter();
    const releases = await Promise.all(
      Array.from({ length: CLOUDFLARE_MAX_CONCURRENT_FETCHES }, () => limiter.acquire()),
    );
    expect(limiter.activeCount()).toBe(6);
    expect(limiter.waitingCount()).toBe(0);

    let queuedResolved = false;
    const queued = limiter.acquire().then((release) => {
      queuedResolved = true;
      return release;
    });
    expect(limiter.waitingCount()).toBe(1);
    expect(limiter.activeCount()).toBe(6);
    await Promise.resolve();
    expect(queuedResolved).toBe(false);

    releases[0]!();
    const queuedRelease = await queued;
    expect(queuedResolved).toBe(true);
    expect(limiter.waitingCount()).toBe(0);
    expect(limiter.activeCount()).toBe(6);

    releases[0]!();
    expect(limiter.activeCount()).toBe(6);

    for (const release of releases.slice(1)) release();
    queuedRelease();
    expect(limiter.activeCount()).toBe(0);
  });

  it("grants slots in strict FIFO order", async () => {
    const limiter = createFetchLimiter(1);
    const first = await limiter.acquire();
    const order: number[] = [];
    const waiters = [1, 2, 3].map((n) =>
      limiter.acquire().then((release) => {
        order.push(n);
        return release;
      }),
    );
    expect(limiter.waitingCount()).toBe(3);

    first();
    const release1 = await waiters[0]!;
    expect(order).toEqual([1]);
    expect(limiter.activeCount()).toBe(1);

    release1();
    const release2 = await waiters[1]!;
    expect(order).toEqual([1, 2]);

    release2();
    const release3 = await waiters[2]!;
    expect(order).toEqual([1, 2, 3]);
    release3();
    expect(limiter.activeCount()).toBe(0);
    expect(limiter.waitingCount()).toBe(0);
  });

  it("rejects queued and pre-aborted waiters with an abort error", async () => {
    const limiter = createFetchLimiter(1);
    const active = await limiter.acquire();

    const controller = new AbortController();
    const queued = limiter.acquire(controller.signal);
    expect(limiter.waitingCount()).toBe(1);
    controller.abort();
    await expect(queued).rejects.toMatchObject({ name: "AbortError" });
    expect(limiter.waitingCount()).toBe(0);
    expect(limiter.activeCount()).toBe(1);

    const preAborted = new AbortController();
    preAborted.abort();
    await expect(limiter.acquire(preAborted.signal)).rejects.toMatchObject({ name: "AbortError" });

    active();
    expect(limiter.activeCount()).toBe(0);
  });

  it("keeps release idempotent without double-decrementing or granting extra slots", async () => {
    const limiter = createFetchLimiter(1);
    const first = await limiter.acquire();
    let secondSettled = false;
    const second = limiter.acquire().then((release) => {
      secondSettled = true;
      return release;
    });
    first();
    first();
    const secondRelease = await second;
    expect(secondSettled).toBe(true);
    expect(limiter.activeCount()).toBe(1);
    expect(limiter.waitingCount()).toBe(0);
    secondRelease();
    secondRelease();
    expect(limiter.activeCount()).toBe(0);

    const acquiredAgain = await limiter.acquire();
    expect(limiter.activeCount()).toBe(1);
    acquiredAgain();
    expect(limiter.activeCount()).toBe(0);
  });
});

describe("proxyLlmSseStream stall watchdogs and fetch limiter", () => {
  it("returns first_byte_timeout (504, retryable) and releases the fetch slot when upstream fetch hangs", async () => {
    const limiter = createFetchLimiter(1);
    let seenSignal: AbortSignal | undefined;
    let observedAbort = false;
    const result = await proxyLlmSseStream({
      upstreamUrl: "https://api.openai.com/v1/chat/completions",
      body: "{}",
      firstByteTimeoutMs: 60,
      fetchLimiter: limiter,
      fetcher: (_input, init) => {
        seenSignal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            observedAbort = true;
            reject(new DOMException("aborted", "AbortError"));
          });
        });
      },
    });

    expect(result).toMatchObject({
      ok: false,
      reason: "first_byte_timeout",
      status: 504,
      retryable: true,
      upstreamUrl: "https://api.openai.com/v1/chat/completions",
    });
    expect(observedAbort).toBe(true);
    expect(seenSignal?.aborted).toBe(true);
    expect(limiter.activeCount()).toBe(0);
    expect(limiter.waitingCount()).toBe(0);
  });

  it("times out a fetcher that ignores AbortSignal and never resolves", async () => {
    const limiter = createFetchLimiter(1);
    const result = await proxyLlmSseStream({
      upstreamUrl: "https://api.openai.com/v1/chat/completions",
      body: "{}",
      firstByteTimeoutMs: 40,
      fetchLimiter: limiter,
      fetcher: () => new Promise<Response>(() => undefined),
    });

    expect(result).toMatchObject({ ok: false, reason: "first_byte_timeout", status: 504, retryable: true });
    expect(limiter.activeCount()).toBe(0);
  });

  it("applies first_byte_timeout when response headers arrive but the first body chunk stalls", async () => {
    const limiter = createFetchLimiter(1);
    let canceled = false;
    const result = await proxyLlmSseStream({
      upstreamUrl: "https://api.openai.com/v1/chat/completions",
      body: "{}",
      firstByteTimeoutMs: 50,
      fetchLimiter: limiter,
      fetcher: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            cancel() {
              canceled = true;
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
    });

    expect(result).toMatchObject({ ok: false, reason: "first_byte_timeout", status: 504, retryable: true });
    expect(canceled).toBe(true);
    expect(limiter.activeCount()).toBe(0);
  });

  it("aborts silent streams with streamIdleTimeoutMs, cancels upstream, and releases the fetch slot", async () => {
    const limiter = createFetchLimiter(1);
    let canceled = false;
    let upstreamAborted = false;
    const result = await proxyLlmSseStream({
      upstreamUrl: "https://api.openai.com/v1/chat/completions",
      body: "{}",
      streamIdleTimeoutMs: 80,
      fetchLimiter: limiter,
      fetcher: async (_input, init) => {
        init?.signal?.addEventListener("abort", () => {
          upstreamAborted = true;
        });
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'));
            },
            cancel() {
              canceled = true;
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(limiter.activeCount()).toBe(1);

    const drained = new Response(result.body).text().catch(() => "");
    const summary = await result.summary;
    expect(summary.aborted).toBe(true);
    expect(summary.idleTimedOut).toBe(true);
    expect(summary.text).toBe("partial");
    expect(canceled).toBe(true);
    expect(upstreamAborted).toBe(true);
    expect(limiter.activeCount()).toBe(0);
    expect(limiter.waitingCount()).toBe(0);
    await drained;
  });

  it("resets streamIdleTimeoutMs on each non-empty SSE chunk", async () => {
    const limiter = createFetchLimiter(1);
    const result = await proxyLlmSseStream({
      upstreamUrl: "https://api.openai.com/v1/chat/completions",
      body: "{}",
      streamIdleTimeoutMs: 90,
      fetchLimiter: limiter,
      fetcher: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              let emitted = 0;
              const timer = setInterval(() => {
                emitted += 1;
                controller.enqueue(
                  encoder.encode(`data: {"choices":[{"delta":{"content":"c${emitted}"}}]}\n\n`),
                );
                if (emitted === 4) {
                  clearInterval(timer);
                  controller.close();
                }
              }, 30);
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const forwarded = await new Response(result.body).text();
    const summary = await result.summary;
    expect(forwarded).toContain("c1");
    expect(forwarded).toContain("c4");
    expect(summary.aborted).toBe(false);
    expect(summary.idleTimedOut).toBeUndefined();
    expect(summary.text).toBe("c1c2c3c4");
    expect(limiter.activeCount()).toBe(0);
  });
});
