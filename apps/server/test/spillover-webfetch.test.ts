import { env, runInDurableObject } from "cloudflare:test";
import * as Exit from "effect/Exit";
import { describe, expect, it } from "vitest";
import type { TockDO } from "../src/do/index.js";
import { Workspace } from "../src/files/Workspace.js";
import { spillToolResult } from "../src/runtime/spillover.js";
import { createWebFetchExtension } from "../src/runtime/tools/webfetch.js";
import type { WorkerEnv } from "../src/worker-env.js";
import { runtimeFor } from "./support/domain.js";

const testEnv = env as unknown as WorkerEnv;
const inDo = (body: (domain: ReturnType<typeof runtimeFor>) => Promise<void>) => {
  const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(`spill-${crypto.randomUUID()}`)) as DurableObjectStub<TockDO>;
  return runInDurableObject(stub, async (_instance, state) => body(runtimeFor(state)));
};

describe("spillToolResult", () => {
  it("previews long strings in a spilled JSON result clipped, not whole", async () => {
    await inDo(async (domain) => {
      const workspace = domain.runSync(Workspace);
      const note = "n".repeat(12_000);
      const raw = JSON.stringify(Array.from({ length: 5 }, (_, i) => ({ id: i, note })));
      const outcome = await domain.runPromise(spillToolResult(workspace, raw));
      expect(outcome.spilled).toBe(true);
      const preview = outcome.spilled ? (outcome.envelope.preview as Array<{ id: number; note: string }>) : [];
      expect(preview[0]!.id).toBe(0);
      expect(preview[0]!.note.length).toBeLessThan(note.length);
      expect(preview[0]!.note).toMatch(/\.\.\.\[\+\d+ chars\]$/);
    });
  });

  it("fails when the workspace has no room for another file", async () => {
    await inDo(async (domain) => {
      const workspace = domain.runSync(Workspace);
      for (let i = 0; i < 500; i++) await domain.runPromise(workspace.write(`/workspace/full/${i}.txt`, "x"));
      const exit = await domain.runPromiseExit(spillToolResult(workspace, "y".repeat(60_000)));
      expect(Exit.isFailure(exit) && exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error).toMatchObject({
        _tag: "WorkspaceLimit",
        reason: "file_count",
      });
    });
  });
});

describe("web_fetch", () => {
  const withFetch = async (answer: (url: string) => Response, run: (fetchPage: (url: string) => Promise<{ ok: boolean; output?: { title?: string; content: string; finalUrl?: string; redirects?: string[] }; code?: string }>, requested: string[]) => Promise<void>) => {
    const realFetch = globalThis.fetch;
    const requested: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      requested.push(url);
      return answer(url);
    }) as typeof fetch;
    try {
      await inDo(async (domain) => {
        const tool = createWebFetchExtension((effect, signal) => domain.runPromise(effect, { signal })).tools![0]!;
        const fetchPage = async (url: string) =>
          ((await tool.execute({ url } as never, {} as never, { abortSignal: new AbortController().signal } as never)) as { details: never }).details;
        await run(fetchPage, requested);
      });
    } finally {
      globalThis.fetch = realFetch;
    }
  };
  const redirectTo = (location: string) => new Response(null, { status: 302, headers: { location } });

  it("returns an HTML page's title and readable text without its scripts and styles", () =>
    withFetch(
      () =>
        new Response(
          "<html><head><title>Lisbon &amp; Porto</title><style>p{color:red}</style></head><body><script>steal()</script><p>Trams run every 8 minutes.</p></body></html>",
          { headers: { "content-type": "text/html; charset=utf-8" } },
        ),
      async (fetchPage) => {
        const page = await fetchPage("https://example.com/guide");
        expect(page.ok).toBe(true);
        expect(page.output?.title).toBe("Lisbon & Porto");
        expect(page.output?.content).toContain("Trams run every 8 minutes.");
        expect(page.output?.content).not.toContain("steal()");
        expect(page.output?.content).not.toContain("color:red");
      },
    ));

  it("follows public redirects and reports where it landed", () =>
    withFetch(
      (url) =>
        url === "https://example.com/old" ? redirectTo("/new") : url === "https://example.com/new" ? redirectTo("https://docs.example.org/page") : new Response("final text"),
      async (fetchPage, requested) => {
        const page = await fetchPage("https://example.com/old");
        expect(page.output).toMatchObject({ content: "final text", finalUrl: "https://docs.example.org/page", redirects: ["https://example.com/old", "https://example.com/new"] });
        expect(requested).toEqual(["https://example.com/old", "https://example.com/new", "https://docs.example.org/page"]);
      },
    ));

  it("refuses private addresses, redirects down to http, endless redirects and oversized pages, and reports an unreachable one as retryable", () => {
    let loops = 0;
    return withFetch(
      (url) =>
        url.endsWith("/offline") ? (() => { throw new TypeError("fetch failed"); })() : url.endsWith("/down") ? redirectTo("http://example.com/plain") : url.includes("/loop") ? redirectTo(`https://example.com/loop${loops++}`) : new Response("x".repeat(2 * 1024 * 1024 + 1)),
      async (fetchPage, requested) => {
        expect((await fetchPage("http://127.0.0.1/admin")).code).toBe("web_fetch_disallowed_url");
        expect(requested).toEqual([]);
        expect((await fetchPage("https://example.com/down")).code).toBe("web_fetch_disallowed_redirect");
        expect((await fetchPage("https://example.com/loop")).code).toBe("web_fetch_too_many_redirects");
        expect((await fetchPage("https://example.com/huge")).code).toBe("web_fetch_too_large");
        expect(await fetchPage("https://example.com/offline")).toMatchObject({ ok: false, code: "web_fetch_unavailable", retryable: true });
      },
    );
  });
});
