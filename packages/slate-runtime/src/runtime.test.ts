import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { transform } from "esbuild";
import { afterEach, describe, expect, it, vi } from "vitest";
import { classes, lint, svgClasses, templates } from "./document-lint";
import {
  getSlateDocsIndex,
  readSlateDocSection,
  SLATE_DOC_TOPICS,
  TDS_ALLOWED_IMPORTS,
  TDS_EXCLUDED_EXPORTS,
  TDS_EXPORT_MANIFEST,
} from "./catalog";
import { buildDocumentHtml, buildProductHtml, buildSlateCsp } from "./html-shell";
import { SLATE_LAZY_PACKS } from "./lazy-packs";
import { resolveStyles, style, tokenVariable } from "./style-shim";

const OUT_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../apps/web/public/slate-runtime/v2",
);

function parseExports(source: string): Set<string> {
  const names = new Set<string>();
  for (const match of source.matchAll(/export\s*\{([^}]*)\}/g)) {
    for (const specifier of match[1]!.split(",")) {
      const trimmed = specifier.trim();
      if (!trimmed) continue;
      const exported = trimmed
        .split(/\s+as\s+/)
        .pop()!
        .trim();
      if (exported) names.add(exported);
    }
  }
  return names;
}

describe("Document.lint", () => {
  it("re-exports the document contract", () => {
    expect(classes).toContain("doc");
    expect(classes).toContain("summary");
    expect(svgClasses).toContain("ink");
    expect(templates).toEqual(["brief", "essay", "post"]);
  });

  it("accepts valid fragments and reports violations", () => {
    expect(lint('<article class="doc" data-template="post"><h2>Hello</h2></article>')).toEqual([]);
    const diagnostics = lint(
      '<article class="doc" data-template="post"><h4>Too deep</h4><div class="card"></div></article>',
    );
    expect(diagnostics.map((diagnostic) => diagnostic.rule)).toEqual(["heading-depth", "no-ui"]);
  });

  it("checks stylesheet and script links for whole pages", () => {
    const bad = lint(
      '<!doctype html><html><head><title>x</title></head><body><article class="doc" data-template="post"></article></body></html>',
      { page: true },
    );
    expect(bad.map((diagnostic) => diagnostic.rule)).toEqual(["stylesheet", "script"]);
  });
});

describe("buildProductHtml", () => {
  it("builds a Product shell with import map, probe, context, and escaped viewer", () => {
    const html = buildProductHtml({
      appId: "app_123",
      slug: "demo",
      title: 'Demo <"App"> & Co',
      versionId: "ver_9",
      runtimeBaseUrl: "https://cdn.example.test/slate-runtime/v2/",
      entryUrl: "/s/demo/_app/entry.js?v=ver_9",
      viewer: { name: "</script><script>alert(1)</script>", scopes: ["a"] },
      hosts: ["api.example.com"],
      theme: "dark",
    });
    expect(html).toContain("<!doctype html>");
    expect(html).toContain('<meta name="color-scheme" content="dark" />');
    expect(html).toContain('localStorage.getItem("zyzz")');
    expect(html).not.toContain("<style>");
    expect(html).toContain('<title>Demo &lt;"App"&gt; &amp; Co</title>');
    expect(html).toContain('href="https://cdn.example.test/slate-runtime/v2/tds.css"');
    expect(html).toContain('src="https://cdn.example.test/slate-runtime/v2/probe.js"');
    expect(html).toContain('import("/s/demo/_app/entry.js?v=ver_9")');
    expect(html).toContain('"react":"https://cdn.example.test/slate-runtime/v2/react.js"');
    expect(html).toContain(
      '"react-dom/client":"https://cdn.example.test/slate-runtime/v2/react-dom-client.js"',
    );
    expect(html).toContain(
      '"react/jsx-runtime":"https://cdn.example.test/slate-runtime/v2/react-jsx-runtime.js"',
    );
    expect(html).toContain('"@tempoxyz/ds":"https://cdn.example.test/slate-runtime/v2/tds.js"');
    expect(html).toContain(
      '"@tempoxyz/ds/admin":"https://cdn.example.test/slate-runtime/v2/tds-admin.js"',
    );
    expect(html).toContain(
      '"@tempoxyz/ds/icons":"https://cdn.example.test/slate-runtime/v2/tds-icons.js"',
    );
    expect(html).toContain('"recharts":"https://cdn.example.test/slate-runtime/v2/recharts.js"');
    expect(html).toContain(
      '"@kiko/ui/headless":"https://cdn.example.test/slate-runtime/v2/studio-headless.js"',
    );
    expect(html).toContain(
      '"@ui-sdk/react/accordion":"https://cdn.example.test/slate-runtime/v2/studio-sdk-accordion.js"',
    );
    expect(html).not.toContain("studio-layer.css");
    const studioHtml = buildProductHtml({
      appId: "app_123",
      slug: "demo",
      title: "Studio",
      versionId: "ver_9",
      runtimeBaseUrl: "https://cdn.example.test/slate-runtime/v2/",
      entryUrl: "/entry.js",
      modules: ["@ui-sdk/react/", "@bklitui/ui/charts", "@kiko/amicro"],
    });
    expect(studioHtml).toContain("studio-layer.css");
    expect(studioHtml).toContain("bklit.css");
    expect(studioHtml).toContain("charts-theme.css");
    expect(studioHtml).toContain("amicro.css");
    expect(html).toContain('"appId":"app_123"');
    expect(html).toContain('"slug":"demo"');
    expect(html).toContain('"versionId":"ver_9"');
    expect(html).toContain('"hosts":["api.example.com"]');
    expect(html).toContain(
      '"viewer":{"name":"\\u003c/script\\u003e\\u003cscript\\u003ealert(1)\\u003c/script\\u003e"',
    );
    expect(html).not.toContain("</script><script>alert(1)</script>");
    expect(html.indexOf('src="https://cdn.example.test/slate-runtime/v2/probe.js"')).toBeLessThan(
      html.indexOf('import("/s/demo/_app/entry.js?v=ver_9")'),
    );
    expect(html).toContain("SlateErrorBoundary");
    expect(html).toContain("__SLATE_CRASH__");
    expect(html).toContain('<div id="root"></div>');
    expect(html).toContain(
      'class="z-theme-tds_2f_web-theme z-theme-tds_2f_web_2f_variables-variables"',
    );
  });

  it("defaults to light theme", () => {
    const html = buildProductHtml({
      appId: "a",
      slug: "s",
      title: "T",
      versionId: "v",
      runtimeBaseUrl: "/slate-runtime/v2",
      entryUrl: "/app.js",
    });
    expect(html).toContain('<meta name="color-scheme" content="light" />');
    expect(html).toContain('<meta name="theme-color" content="#ffffff" />');
    expect(html).toContain('localStorage.getItem("zyzz")');
    expect(html).not.toContain("<style>");
    expect(html).toContain('href="/slate-runtime/v2/tds.css"');
    expect(html).toContain('<meta name="slate-base" content="/">');
  });

  it("emits the slate-base meta for path-scoped apps", () => {
    const html = buildProductHtml({
      appId: "a",
      slug: "demo",
      title: "T",
      versionId: "v",
      runtimeBaseUrl: "/slate-runtime/v2",
      entryUrl: "/app.js",
      basePath: "/s/demo/",
    });
    expect(html).toContain('<meta name="slate-base" content="/s/demo/">');
  });

  it("maps common semantic token aliases cleanly in style()", () => {
    const resolved = resolveStyles({
      backgroundColor: "surface.secondary",
      borderColor: "border.card",
      borderRadius: "m",
    });
    expect(resolved.backgroundColor).toBe("var(--z-tds_2f_web-color-background-secondary)");
    expect(resolved.borderColor).toBe("var(--z-tds_2f_web-color-line-card)");
    expect(resolved.borderRadius).toBe("var(--z-tds_2f_web-radius-md)");
    expect(resolveStyles({ borderRadius: "max" }).borderRadius).toBe(
      "var(--z-tds_2f_web-radius-full)",
    );
  });
});

describe("buildDocumentHtml", () => {
  it("wraps fragments and passes Document.lint as a page", () => {
    const html = buildDocumentHtml({
      html: '<article class="doc" data-template="post"><h1>Title</h1><p>Body text.</p></article>',
      runtimeBaseUrl: "https://cdn.example.test/slate-runtime/v2/",
      title: "Post & Notes",
      viewer: { role: "reader", html: "</script>" },
    });
    expect(html).toContain("<title>Post &amp; Notes</title>");
    expect(html).toContain(
      'href="https://cdn.example.test/slate-runtime/v2/document/document.css"',
    );
    expect(html).toContain(
      '<script defer src="https://cdn.example.test/slate-runtime/v2/document/script.js"></script>',
    );
    expect(html).toContain('src="https://cdn.example.test/slate-runtime/v2/probe.js"');
    expect(html).toContain('"surface":"document"');
    expect(html).toContain('"viewer":{"role":"reader","html":"\\u003c/script\\u003e"}');
    expect(html).toContain('<meta name="slate-base" content="/">');
    expect(lint(html, { page: true })).toEqual([]);
  });

  it("emits slate-base for scoped documents in both wrapped and full pages", () => {
    const wrapped = buildDocumentHtml({
      html: '<article class="doc" data-template="post"><h1>Scoped</h1></article>',
      runtimeBaseUrl: "/slate-runtime/v2",
      basePath: "/s/scoped/",
    });
    expect(wrapped).toContain('<meta name="slate-base" content="/s/scoped/">');
    const full = buildDocumentHtml({
      html: '<!doctype html><html><head><title>Old</title></head><body><article class="doc" data-template="post"><h1>Scoped</h1></article></body></html>',
      runtimeBaseUrl: "/slate-runtime/v2",
      basePath: "/s/scoped/",
    });
    expect(full).toContain('<meta name="slate-base" content="/s/scoped/">');
    expect(lint(full, { page: true })).toEqual([]);
  });

  it("rewrites links in full documents and injects probe and context", () => {
    const source = `<!doctype html>
<html lang="en">
<head>
<title>Old</title>
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/@tempoxyz/ds@x/dist/document/document.css" />
<script defer src="https://cdn.jsdelivr.net/npm/@tempoxyz/ds@x/dist/document/script.js"></script>
</head>
<body><article class="doc" data-template="essay"><h1>Essay</h1></article></body>
</html>`;
    const html = buildDocumentHtml({
      html: source,
      runtimeBaseUrl: "/slate-runtime/v2",
      title: "New Title",
    });
    expect(html).toContain("<title>New Title</title>");
    expect(html).not.toContain("jsdelivr");
    expect(html).toContain('href="/slate-runtime/v2/document/document.css"');
    expect(html).toContain('<script defer src="/slate-runtime/v2/document/script.js"></script>');
    expect(html).toContain('src="/slate-runtime/v2/probe.js"');
    expect(html).toContain("window.__SLATE__");
    expect(lint(html, { page: true })).toEqual([]);
  });

  it("injects missing links into full documents", () => {
    const html = buildDocumentHtml({
      html: '<html><head></head><body><article class="doc" data-template="brief"><h1>Brief</h1></article></body></html>',
      runtimeBaseUrl: "/rt",
      title: "Brief",
    });
    expect(html).toContain('href="/rt/document/document.css"');
    expect(html).toContain('<script defer src="/rt/document/script.js"></script>');
    expect(lint(html, { page: true })).toEqual([]);
  });
});

describe("buildSlateCsp", () => {
  it("builds restrictive directives from hosts, runtime origin, and frame ancestors", () => {
    const csp = buildSlateCsp({
      hosts: ["api.example.com", "https://other.test", "api.example.com", "'self'"],
      runtimeOrigin: "https://runtime.example.com/",
      frameAncestors: ["https://app.kiko.works", "'self'"],
    });
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'self' 'unsafe-inline' https://runtime.example.com");
    expect(csp).toContain("style-src 'self' 'unsafe-inline' https://runtime.example.com");
    expect(csp).toContain("connect-src 'self' https://api.example.com https://other.test");
    expect(csp).toContain("font-src 'self' data: https://runtime.example.com");
    expect(csp).toContain("frame-ancestors https://app.kiko.works 'self'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'self'");
  });

  it("defaults frame-ancestors to self and accepts a string", () => {
    expect(buildSlateCsp()).toContain("frame-ancestors 'self'");
    expect(buildSlateCsp({ frameAncestors: "https://app.kiko.works" })).toContain(
      "frame-ancestors https://app.kiko.works",
    );
  });
});

describe("style shim", () => {
  it("resolves TDS token keys to CSS variables", () => {
    const props = style({
      padding: "24",
      color: "content.primary",
      display: "grid",
      gap: "16",
      borderRadius: "xs",
      borderWidth: "thin",
      transitionDuration: "160",
      transitionTimingFunction: "snappy",
      boxShadow: "regular",
      typography: "body.b2",
    })();
    expect(props.style).toEqual({
      padding: "var(--z-tds_2f_web-spacing-24)",
      color: "var(--z-tds_2f_web-color-content-primary)",
      display: "grid",
      gap: "var(--z-tds_2f_web-spacing-16)",
      borderRadius: "var(--z-tds_2f_web-radius-xs)",
      borderWidth: "var(--z-tds_2f_web-borderWidth-thin)",
      transitionDuration: "var(--z-tds_2f_web-transitionDuration-160)",
      transitionTimingFunction: "var(--z-tds_2f_web-ease-snappy)",
      boxShadow: "var(--z-tds_2f_web-shadow-regular)",
      fontFamily: "var(--z-tds_2f_web-typography-body-b2-fontFamily)",
      fontSize: "var(--z-tds_2f_web-typography-body-b2-fontSize)",
      fontWeight: "var(--z-tds_2f_web-typography-body-b2-fontWeight)",
      letterSpacing: "var(--z-tds_2f_web-typography-body-b2-letterSpacing)",
      lineHeight: "var(--z-tds_2f_web-typography-body-b2-lineHeight)",
    });
  });

  it("encodes token names and preserves literal CSS values", () => {
    expect(tokenVariable("spacing.-24")).toBe("--z-tds_2f_web-spacing-_2d_24");
    expect(tokenVariable("spacing.0-5")).toBe("--z-tds_2f_web-spacing-0_2d_5");
    expect(resolveStyles({ margin: "-24", rowGap: "0-5" })).toEqual({
      margin: "var(--z-tds_2f_web-spacing-_2d_24)",
      rowGap: "var(--z-tds_2f_web-spacing-0_2d_5)",
    });
    expect(
      resolveStyles({
        padding: "12px",
        paddingTop: "1rem",
        color: "#fff",
        backgroundColor: "rgb(0 0 0 / 0.5)",
        boxShadow: "0 1px 2px #000",
        width: "100%",
        borderRadius: "24rem !custom",
        display: "grid",
      }),
    ).toEqual({
      padding: "12px",
      paddingTop: "1rem",
      color: "#fff",
      backgroundColor: "rgb(0 0 0 / 0.5)",
      boxShadow: "0 1px 2px #000",
      width: "100%",
      borderRadius: "24rem",
      display: "grid",
    });
  });

  it("merges className and style overrides into the callable", () => {
    const card = style({ padding: "24", color: "content.primary" });
    const merged = card({
      className: "extra",
      style: { padding: "16", backgroundColor: "background.elevated" },
    });
    expect(merged.className).toBe("extra");
    expect(merged.style).toEqual({
      padding: "var(--z-tds_2f_web-spacing-16)",
      color: "var(--z-tds_2f_web-color-content-primary)",
      backgroundColor: "var(--z-tds_2f_web-color-background-elevated)",
    });
  });

  it("runs from the built style-shim.js file", async () => {
    const built = join(OUT_DIR, "style-shim.js");
    expect(existsSync(built)).toBe(true);
    const module = (await import(`${pathToFileURL(built).href}?t=${Date.now()}`)) as {
      style: typeof style;
    };
    expect(module.style({ padding: "24", color: "content.primary" })().style).toEqual({
      padding: "var(--z-tds_2f_web-spacing-24)",
      color: "var(--z-tds_2f_web-color-content-primary)",
    });
  });
});

describe("probe transport scoping", () => {
  const originalFetch = window.fetch;
  const originalEventSource = window.EventSource;
  const originalWebSocket = window.WebSocket;
  const originalConsoleError = console.error;
  const originalConsoleWarn = console.warn;

  afterEach(() => {
    window.fetch = originalFetch;
    window.EventSource = originalEventSource;
    window.WebSocket = originalWebSocket;
    console.error = originalConsoleError;
    console.warn = originalConsoleWarn;
    document.head.innerHTML = "";
    document.body.innerHTML = "";
    vi.resetModules();
  });

  it("rewrites fetch, EventSource, and WebSocket under slate-base for path-scoped apps", async () => {
    document.head.innerHTML = '<meta name="slate-base" content="/s/demo/">';
    const fetched: string[] = [];
    const nativeFetch = vi.fn(async (input: RequestInfo | URL) => {
      fetched.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      return new Response("ok", { status: 200 });
    });
    window.fetch = nativeFetch as unknown as typeof window.fetch;
    const events: string[] = [];
    class FakeEventSource {
      constructor(url: string | URL) {
        events.push(String(url));
      }
      close(): void {}
    }
    const sockets: string[] = [];
    class FakeWebSocket {
      constructor(url: string | URL, _protocols?: string | string[]) {
        sockets.push(String(url));
      }
      close(): void {}
    }
    window.EventSource = FakeEventSource as unknown as typeof EventSource;
    window.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    vi.resetModules();
    await import("./probe");

    const origin = window.location.origin;
    const wsOrigin = origin.replace(/^http/, "ws");
    await window.fetch("/api/items?page=2");
    expect(fetched).toEqual(["/s/demo/api/items?page=2"]);

    new window.EventSource("/events?lastEventId=4");
    new window.EventSource(`${origin}/events`);
    new window.EventSource("https://other.test/events");
    expect(events).toEqual([
      "/s/demo/events?lastEventId=4",
      `${origin}/s/demo/events`,
      "https://other.test/events",
    ]);

    new window.WebSocket("/ws?room=1");
    new window.WebSocket(`${wsOrigin}/ws`, "slate");
    new window.WebSocket(`${wsOrigin}/ws/extra?x=1`);
    new window.WebSocket("wss://other.test/ws");
    expect(sockets).toEqual([
      `${wsOrigin}/s/demo/ws?room=1`,
      `${wsOrigin}/s/demo/ws`,
      `${wsOrigin}/s/demo/ws/extra?x=1`,
      "wss://other.test/ws",
    ]);
  });

  it("leaves transport URLs untouched when basePath is root", async () => {
    const events: string[] = [];
    const sockets: string[] = [];
    class FakeEventSource {
      constructor(url: string | URL) {
        events.push(String(url));
      }
      close(): void {}
    }
    class FakeWebSocket {
      constructor(url: string | URL) {
        sockets.push(String(url));
      }
    }
    window.EventSource = FakeEventSource as unknown as typeof EventSource;
    window.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    vi.resetModules();
    await import("./probe");
    new window.EventSource("/events");
    new window.WebSocket("/ws");
    expect(events).toEqual(["/events"]);
    expect(sockets).toEqual(["/ws"]);
  });
});

describe("catalog and generated runtime assets", () => {
  it("curates excluded exports and allowed imports", () => {
    expect([...TDS_EXCLUDED_EXPORTS].sort()).toEqual(
      [
        "AddressCard",
        "Amount",
        "AmountInput",
        "AssetChip",
        "BadgedLogo",
        "Hex",
        "Identicon",
        "NetworkLogo",
        "Token",
        "TokenLogo",
        "TempoLogo",
        "AgentLogo",
        "GetStartedVisual",
        "HeroVisual",
        "SuccessHero",
      ].sort(),
    );
    expect([...TDS_ALLOWED_IMPORTS].sort()).toEqual(
      [
        "react",
        "react-dom/client",
        "react/jsx-runtime",
        "@tempoxyz/ds",
        "@tempoxyz/ds/admin",
        "@tempoxyz/ds/icons",
        "recharts",
        "@kiko/ui",
        "@kiko/ui/headless",
        "@kiko/behaviors",
        "@kiko/amicro",
        "@bklitui/ui/charts",
        "sonner",
        "vaul",
        "@tanstack/react-virtual",
        "@tanstack/react-table",
        "@tanstack/react-query",
        "dayjs",
        "@dnd-kit/core",
        "@dnd-kit/sortable",
        "@dnd-kit/utilities",
        "zod",
        "marked",
        "dompurify",
        "minisearch",
        "d3-dsv",
        "swr",
        "idb-keyval",
        "zustand",
        "immer",
        "fractional-indexing",
        "es-toolkit",
        "nanoid",
        "motion/mini",
        "react-resizable-panels",
        "cmdk",
        "react-hook-form",
        "hotkeys-js",
        "fflate",
        "diff",
      ].sort(),
    );
    for (const pack of SLATE_LAZY_PACKS) {
      expect(TDS_ALLOWED_IMPORTS.has(pack.specifier), `${pack.specifier} allowed`).toBe(true);
    }
  });

  it("generates a manifest matching the built bundles", () => {
    expect(TDS_EXPORT_MANIFEST.web).toContain("Button");
    expect(TDS_EXPORT_MANIFEST.web).toContain("Stack");
    expect(TDS_EXPORT_MANIFEST.web).toContain("style");
    expect(TDS_EXPORT_MANIFEST.admin).toEqual(["AdminShell", "Spotlight"]);
    expect(TDS_EXPORT_MANIFEST.icons).toContain("ArrowRight");
    for (const excluded of TDS_EXCLUDED_EXPORTS) {
      expect(TDS_EXPORT_MANIFEST.web).not.toContain(excluded);
    }
    const webExports = parseExports(readFileSync(join(OUT_DIR, "tds.js"), "utf8"));
    expect([...webExports].sort()).toEqual([...TDS_EXPORT_MANIFEST.web].sort());
    const adminExports = parseExports(readFileSync(join(OUT_DIR, "tds-admin.js"), "utf8"));
    expect([...adminExports].sort()).toEqual([...TDS_EXPORT_MANIFEST.admin].sort());
    const iconExports = parseExports(readFileSync(join(OUT_DIR, "tds-icons.js"), "utf8"));
    expect([...iconExports].sort()).toEqual([...TDS_EXPORT_MANIFEST.icons].sort());
  });

  it("provides progressive Slate docs", () => {
    const index = getSlateDocsIndex();
    expect(index.split("\n").length).toBeLessThanOrEqual(90);
    expect(index).toContain("Document");
    expect(index).toContain("Product");
    expect(index).toContain("server.ts");
    expect(index).toContain("Crypto/Tempo-branded");
    expect(SLATE_DOC_TOPICS).toEqual(
      expect.arrayContaining(["product", "document", "styling", "server", "icons", "admin"]),
    );
    const product = readSlateDocSection(" PRODUCT ");
    expect(product).toContain("createRoot");
    expect(product).toContain("Button");
    expect(product).not.toContain("AddressCard");
    const server = readSlateDocSection("server");
    expect(server).toContain("env.sql");
    expect(server).toContain('new WebSocket("/ws")');
    expect(server).toContain("Hibernatable WebSockets");
    expect(server).toContain("presence.state");
    expect(server).toContain("presence.join");
    expect(server).toContain("presence.leave");
    expect(server).toContain('new EventSource("/events")');
    expect(server).toContain("Last-Event-ID");
    expect(server).toContain("env.broadcast(topic, payload)");
    expect(server).toContain('export const views = [{ uri: "slate://views/...", name, description, mimeType?, run }]');
    expect(server).toContain("env.emit(name, payload)");
    expect(server).toContain("subscribe_event");
    expect(server).toContain("create_share_link");
    expect(server).toContain("revoke_share_link");
    expect(server).toContain("__slate_share");
    expect(index).toContain("/ws");
    expect(index).toContain("/events");
    expect(index).toContain("create_share_link");
    expect(readSlateDocSection("icons")).toContain("ArrowRight");
    expect(readSlateDocSection("missing")).toBeUndefined();
  });

  it("emits every runtime file into apps/web/public/slate-runtime/v2", () => {
    const expected = [
      "document/document.css",
      "document/script.js",
      "document/highlight.js",
      "style-shim.js",
      "react.js",
      "react-dom-client.js",
      "react-jsx-runtime.js",
      "tds.js",
      "tds.css",
      "tds-admin.js",
      "tds-icons.js",
      "recharts.js",
      "studio-headless.js",
      "studio-behaviors.js",
      "studio-bklit.js",
      "studio-amicro.js",
      "studio-vaul.js",
      "studio-sonner.js",
      "studio-layer.css",
      "bklit.css",
      "charts-theme.css",
      "amicro.css",
      "studio-sdk-accordion.js",
      "modern-screenshot.js",
      "probe.js",
      "fonts/Inter-latin.woff2",
      "fonts/JetBrainsMono-Regular-latin.woff2",
    ];
    for (const file of expected) {
      const path = join(OUT_DIR, file);
      expect(existsSync(path), `${file} should exist`).toBe(true);
      expect(statSync(path).size, `${file} should be non-empty`).toBeGreaterThan(0);
    }
    const dsEntry = fileURLToPath(import.meta.resolve("@tempoxyz/ds"));
    const dsFonts = resolve(dirname(dsEntry), "../fonts");
    const sourceFonts = readdirSync(dsFonts).filter((name) => name.endsWith(".woff2"));
    expect(sourceFonts.length).toBeGreaterThan(0);
    const tdsCss = readFileSync(join(OUT_DIR, "tds.css"), "utf8");
    const documentCss = readFileSync(join(OUT_DIR, "document", "document.css"), "utf8");
    const referencedFonts = new Set(
      [...`${tdsCss}\n${documentCss}`.matchAll(/fonts\/([A-Za-z0-9._-]+\.woff2)/g)].map(
        (match) => match[1]!,
      ),
    );
    expect(referencedFonts.has("Inter-latin.woff2")).toBe(true);
    expect(referencedFonts.has("Inter-Variable.woff2")).toBe(false);
    for (const font of sourceFonts) {
      const copied = existsSync(join(OUT_DIR, "fonts", font));
      if (referencedFonts.has(font)) {
        expect(copied, `${font} should be copied`).toBe(true);
        expect(statSync(join(OUT_DIR, "fonts", font)).size).toBeGreaterThan(0);
      } else {
        expect(copied, `${font} is unreferenced and should be skipped`).toBe(false);
      }
    }
    expect(tdsCss).toContain("--z-tds_2f_web-color-content-primary");
    expect(documentCss).toContain("fonts/Inter-latin.woff2");
    expect(tdsCss).not.toContain("zyzz-assets/");
    const tdsJs = readFileSync(join(OUT_DIR, "tds.js"), "utf8");
    expect(tdsJs).toContain('from"react"');
    expect(tdsJs).toContain('from"react-dom"');
    expect(tdsJs).toContain('from"react/jsx-runtime"');
    const reactDomClient = readFileSync(join(OUT_DIR, "react-dom-client.js"), "utf8");
    const reactDomExports = parseExports(reactDomClient);
    expect(reactDomExports).toContain("createRoot");
    expect(reactDomExports).toContain("createPortal");
    const reactExports = parseExports(readFileSync(join(OUT_DIR, "react.js"), "utf8"));
    expect(reactExports).toContain("useState");
    expect(reactExports).toContain("createElement");
    expect(reactExports).toContain("act");
    const jsxExports = parseExports(readFileSync(join(OUT_DIR, "react-jsx-runtime.js"), "utf8"));
    expect(jsxExports).toContain("jsx");
    expect(jsxExports).toContain("jsxs");
    expect(jsxExports).toContain("Fragment");
    const probe = readFileSync(join(OUT_DIR, "probe.js"), "utf8");
    expect(probe).toContain("slate:health");
    expect(probe).toContain("slate:snapshot");
    expect(probe).toContain("slate:snapshot-result");
    expect(probe).toContain("slate:act");
    expect(probe).toContain("slate:act-result");
    expect(probe).toContain("modern-screenshot.js");
    expect(probe).toContain("slate-base");
    expect(probe).toContain("_error");
    expect(probe).toContain("/api/");
    expect(probe).toContain("EventSource");
    expect(probe).toContain("WebSocket");
    expect(probe).toContain("/events");
    expect(probe).toContain("/ws");
  });

  it("emits valid ESM lazy packs and maps every pack for Product apps", async () => {
    const html = buildProductHtml({
      appId: "app",
      slug: "demo",
      title: "Demo",
      versionId: "v1",
      runtimeBaseUrl: "https://cdn.example.test/slate-runtime/v2/",
      entryUrl: "/entry.js",
    });
    for (const pack of SLATE_LAZY_PACKS) {
      const path = join(OUT_DIR, pack.file);
      expect(existsSync(path), `${pack.file} should exist`).toBe(true);
      const source = readFileSync(path, "utf8");
      expect(source.length).toBeGreaterThan(0);
      const result = await transform(source, {
        loader: "js",
        format: "esm",
        target: "es2022",
      });
      expect(result.code.length).toBeGreaterThan(0);
      expect(parseExports(source).size, `${pack.file} should export ESM symbols`).toBeGreaterThan(
        0,
      );
      for (const match of source.matchAll(
        /(?:^|;)\s*(?:import|export)\b[^;]*?\bfrom\s*["']([^"']+)["']/g,
      )) {
        const specifier = match[1]!;
        expect(
          html,
          `${pack.file} imports ${specifier}, which must be in the Product import map`,
        ).toContain(`"${specifier}":"https://cdn.example.test/slate-runtime/v2/`);
      }
      expect(html).toContain(
        `"${pack.specifier}":"https://cdn.example.test/slate-runtime/v2/${pack.file}"`,
      );
    }
    const reactQuery = SLATE_LAZY_PACKS.find(
      (pack) => pack.specifier === "@tanstack/react-query",
    );
    expect(reactQuery?.file).toBe("packs/tanstack-react-query.js");
    const reactQuerySource = readFileSync(join(OUT_DIR, "packs/tanstack-react-query.js"), "utf8");
    const reactQueryExports = parseExports(reactQuerySource);
    expect(reactQueryExports).toContain("QueryClient");
    expect(reactQueryExports).toContain("QueryClientProvider");
    expect(reactQueryExports).toContain("useQuery");
    expect(reactQueryExports).toContain("useMutation");
    expect(reactQuerySource).toContain('from"react"');
    expect(reactQuerySource).toContain('from"react/jsx-runtime"');
  });
});
