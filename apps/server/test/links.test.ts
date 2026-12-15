import { SELF } from "./support/self.js";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { handleLink, parseHead, publicUrl, resolveIcon, resolveLink, type Fetcher } from "../src/http/links.js";
import { fixtureFetch } from "../src/http/link-fixtures.js";

const html = (head: string) => new Response(`<html><head>${head}</head><body><title>not this</title></body></html>`, { headers: { "content-type": "text/html" } });

describe("link resolver", () => {
  it("rejects non-http, private, loopback and port-bearing URLs", () => {
    for (const bad of [
      "ftp://example.com/",
      "javascript:alert(1)",
      "http://localhost/",
      "http://foo.localhost/",
      "http://127.0.0.1/",
      "http://2130706433/",
      "http://10.1.2.3/",
      "http://172.20.0.1/",
      "http://192.168.1.1/",
      "http://169.254.169.254/latest/meta-data",
      "http://[::1]/",
      "http://printer.local/",
      "http://intranet/",
      "https://example.com:8443/",
      "https://user:pass@example.com/",
    ])
      expect(publicUrl(bad), bad).toBeNull();
    expect(publicUrl("https://example.com/docs")?.href).toBe("https://example.com/docs");
    expect(publicUrl("http://8.8.8.8/")?.hostname).toBe("8.8.8.8");
  });

  it("reads og tags before <title>, ranks icon links and resolves them against the page", async () => {
    const base = new URL("https://www.example.com/a/b");
    const head = await parseHead(
      '<title>Plain &amp; simple</title><meta property="og:site_name" content="Example"><link rel="apple-touch-icon" href="/touch.png"><link rel="icon" href="fav.svg"><meta property="og:image" content="/card.png">',
      base,
    );
    expect(head).toEqual({ title: "Plain & simple", site: "Example", favicon: "https://www.example.com/a/fav.svg", image: "https://www.example.com/card.png" });
    expect((await parseHead('<meta property="og:title" content="OG wins"><title>t</title>', base)).title).toBe("OG wins");
    const bare = await parseHead("<p>no head</p>", base);
    expect(bare.site).toBe("example.com");
    expect(bare.favicon).toBe("https://www.example.com/favicon.ico");
  });

  it("follows redirects only to public hosts and falls back when the fetch fails", async () => {
    const toPrivate: Fetcher = async () => new Response(null, { status: 302, headers: { location: "http://127.0.0.1/admin" } });
    const preview = await Effect.runPromise(resolveLink(new URL("https://example.com/x"), toPrivate));
    expect(preview).toMatchObject({ title: null, site: "example.com", favicon: "https://example.com/favicon.ico" });

    const hops: string[] = [];
    const redirecting: Fetcher = async (input) => {
      hops.push(input);
      return input.endsWith("/old") ? new Response(null, { status: 301, headers: { location: "/new" } }) : html("<title>Moved</title>");
    };
    expect((await Effect.runPromise(resolveLink(new URL("https://example.com/old"), redirecting))).title).toBe("Moved");
    expect(hops).toEqual(["https://example.com/old", "https://example.com/new"]);

    const released: string[] = [];
    const tracked = (name: string) => new ReadableStream({ pull: (controller) => controller.enqueue(new Uint8Array(1024)), cancel: () => void released.push(name) });
    const wasteful: Fetcher = async (input) =>
      input.endsWith("/moved")
        ? new Response(tracked("redirect"), { status: 302, headers: { location: "/gone" } })
        : new Response(tracked("error page"), { status: 500 });
    expect((await Effect.runPromise(resolveLink(new URL("https://example.com/moved"), wasteful))).title).toBeNull();
    expect(released).toEqual(["redirect", "error page"]);

    const throwing: Fetcher = async () => {
      throw new Error("offline");
    };
    expect((await Effect.runPromise(resolveLink(new URL("https://example.com/"), throwing))).title).toBeNull();
  });

  it("caps oversized icons and refuses non-image bodies", async () => {
    const big: Fetcher = async (input) =>
      input.endsWith("/") ? html('<link rel="icon" href="/big.png">') : input.endsWith("big.png") ? new Response(new Uint8Array(300 * 1024), { headers: { "content-type": "image/png" } }) : new Response("<html>", { headers: { "content-type": "text/html" } });
    expect(await Effect.runPromise(resolveIcon("example.com", big))).toBeNull();
    const icon = await Effect.runPromise(resolveIcon("github.com", fixtureFetch));
    expect(icon?.type).toBe("image/svg+xml");
  });

  it("stops reading HTML after 64 KiB and checks at most 3 icon candidates on cache miss", async () => {
    const base = new URL("https://example.com/");
    const beyondCap = `<html><head><!--${"x".repeat(70 * 1024)}--><title>Beyond cap</title></head><body></body></html>`;
    expect((await parseHead(beyondCap, base)).title).toBeNull();

    const fetched: string[] = [];
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const fourIcons: Fetcher = async (input) => {
      fetched.push(input);
      if (input === "https://four.example/") {
        return html(
          '<link rel="icon" href="/a.svg" type="image/svg+xml">' +
            '<link rel="apple-touch-icon" href="/b.png">' +
            '<link rel="icon" href="/c.png" type="image/png" sizes="96x96">' +
            '<link rel="icon" href="/d.png" type="image/png" sizes="32x32">',
        );
      }
      if (input === "https://four.example/a.svg") {
        return new Response("<!doctype html><html><body>SPA</body></html>", {
          headers: { "content-type": "image/svg+xml" },
        });
      }
      if (input === "https://four.example/d.png") {
        return new Response(png, { headers: { "content-type": "image/png" } });
      }
      return new Response(null, { status: 404 });
    };
    expect(await Effect.runPromise(resolveIcon("four.example", fourIcons))).toBeNull();
    expect(fetched).not.toContain("https://four.example/d.png");
  });

  it("falls through broken SPA svg icon links to valid apple-touch-icon/png candidates", async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const spaSite: Fetcher = async (input) => {
      if (input === "https://doop.example/") {
        return html(
          '<link rel="icon" href="/favicon.ico" sizes="32x32">' +
            '<link rel="icon" href="/favicon.png" type="image/png" sizes="96x96">' +
            '<link rel="icon" href="/favicon.svg" type="image/svg+xml">' +
            '<link rel="apple-touch-icon" href="/apple-touch-icon.png">',
        );
      }
      if (input === "https://doop.example/favicon.svg") {
        // SPA fallback returning HTML instead of an SVG.
        return new Response("<!doctype html><html><body>SPA</body></html>", {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (input === "https://doop.example/apple-touch-icon.png") {
        return new Response(pngBytes, { headers: { "content-type": "image/png" } });
      }
      return new Response(null, { status: 404 });
    };
    const icon = await Effect.runPromise(resolveIcon("doop.example", spaSite));
    expect(icon?.type).toBe("image/png");
    expect(icon?.body).toEqual(pngBytes);
  });

  it("falls back to parent domain for API/MCP subdomains but never shared hosting roots", async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const seen: string[] = [];
    const fetcher: Fetcher = async (input) => {
      seen.push(input);
      if (input === "https://acme.example/apple-touch-icon.png") {
        return new Response(pngBytes, { headers: { "content-type": "image/png" } });
      }
      if (input === "https://vercel.app/favicon.ico") {
        return new Response(pngBytes, { headers: { "content-type": "image/png" } });
      }
      return new Response(null, { status: 404 });
    };

    const mcpSubdomainIcon = await Effect.runPromise(resolveIcon("mcp.acme.example", fetcher));
    expect(mcpSubdomainIcon?.type).toBe("image/png");
    expect(seen).toContain("https://acme.example/apple-touch-icon.png");

    seen.length = 0;
    const sharedHostIcon = await Effect.runPromise(resolveIcon("my-app.vercel.app", fetcher));
    expect(sharedHostIcon).toBeNull();
    expect(seen.some((u) => u.startsWith("https://vercel.app/"))).toBe(false);
  });

  it("serves previews and icon bytes from the endpoint and caches them", async () => {
    let calls = 0;
    const counting: Fetcher = async (input, init) => (calls++, fixtureFetch(input, init));
    const cache = await caches.open("links-test");
    const first = await Effect.runPromise(handleLink(new URL("http://x/api/link?url=https://github.com/keyurbodar/kiko"), counting, cache));
    expect(await first.json()).toMatchObject({ title: "keyurbodar/kiko", site: "GitHub", favicon: "https://github.com/fixture-icon.svg" });
    const again = await Effect.runPromise(handleLink(new URL("http://x/api/link?url=https://github.com/keyurbodar/kiko"), counting, cache));
    expect(await again.json()).toMatchObject({ title: "keyurbodar/kiko" });
    expect(calls).toBe(1);
    const icon = await Effect.runPromise(handleLink(new URL("http://x/api/link/icon?host=example.com"), fixtureFetch, null));
    expect(icon.headers.get("content-type")).toBe("image/svg+xml");
    expect(icon.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("refuses private targets at the route without fetching", async () => {
    const response = await SELF.fetch("http://kiko.local/api/link?url=http://169.254.169.254/");
    expect(response.status).toBe(400);
    expect((await SELF.fetch("http://kiko.local/api/link/icon?host=a/b")).status).toBe(400);
  });
});
