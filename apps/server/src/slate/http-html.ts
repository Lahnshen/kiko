import type { BuildSlateHtmlInput, SlateViewer } from "./http-types.js";
import { UI_SDK_MODULE_IDS } from "./validator-runtime-exports.js";

export interface BuildSlateHtmlOptions extends BuildSlateHtmlInput {
  readonly basePath?: string;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function escapeAttribute(value: string): string {
  return escapeHtml(value);
}

function runtimeBaseUrl(runtimeOrigin: string | undefined): string {
  const trimmed = runtimeOrigin?.trim() ?? "";
  const origin = trimmed ? trimmed.replace(/\/+$/, "") : "";
  return `${origin}/slate-runtime/v2`;
}

function slateBasePath(input: BuildSlateHtmlOptions): string {
  if (input.basePath) return input.basePath;
  if (input.baseHref) return input.baseHref;
  if (input.runtimeOrigin?.trim()) return "/";
  return `/s/${encodeURIComponent(input.app.slug)}/`;
}

function slateBaseMetaTag(input: BuildSlateHtmlOptions): string {
  return `<meta name="slate-base" content="${escapeAttribute(slateBasePath(input))}">`;
}

const SLATE_RUNTIME_REV = "20261217c";

/** Official `@tempoxyz/ds/dist/zyzz.js` pre-paint color-scheme initializer. */
const ZYZZ_INIT_SCRIPT =
  '(()=>{try{const value=JSON.parse(localStorage.getItem("zyzz")||"null");if(!value||typeof value!=="object"||Array.isArray(value))return;const root=document.documentElement;const catalog=new Map([]);if(Object.hasOwn(value,"set")&&typeof value.set==="string"&&catalog.has(value.set)){root.classList.remove(...catalog.values());root.classList.add(catalog.get(value.set))}const schemes=new Map([["dark","z_scheme-dark"],["light","z_scheme-light"],["light dark","z_scheme-light-dark"]]);if(Object.hasOwn(value,"colorScheme")){if(value.colorScheme===null){root.classList.remove(...schemes.values());root.style.removeProperty("color-scheme")}else if(schemes.has(value.colorScheme)){root.classList.remove(...schemes.values());root.classList.add(schemes.get(value.colorScheme));root.style.colorScheme=value.colorScheme}}}catch{}})();';

function runtimeAssetUrl(name: string, runtimeOrigin: string | undefined): string {
  const base = `${runtimeBaseUrl(runtimeOrigin)}/${name}`;
  return name.endsWith(".js") || name.endsWith(".css") ? `${base}?r=${SLATE_RUNTIME_REV}` : base;
}

function serializeForScript(value: unknown): string {
  const json = JSON.stringify(value);
  if (json === undefined) return "null";
  return json
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function viewerContextScript(context: Record<string, unknown>): string {
  return `<script>window.__SLATE__ = ${serializeForScript(context)}; window.__SLATE_VIEWER__ = window.__SLATE__.viewer;</script>`;
}

function viewerMetaTag(viewer: SlateViewer): string {
  return `<meta name="tock-slate" content='{"viewer":"${viewer}"}'>`;
}

function documentSource(files: Record<string, string>): string | null {
  for (const key of ["index.html", "document.html", "doc.html", "app.html"]) {
    const value = files[key];
    if (typeof value === "string") return value;
  }
  for (const key of Object.keys(files).sort()) {
    if (!key.endsWith(".html")) continue;
    const value = files[key];
    if (typeof value === "string") return value;
  }
  return null;
}

function injectIntoHead(html: string, snippet: string): string {
  const headClose = html.search(/<\/head\s*>/i);
  if (headClose >= 0) {
    return `${html.slice(0, headClose)}  ${snippet}\n  ${html.slice(headClose)}`;
  }
  const htmlOpen = /<html[^>]*>/i.exec(html);
  if (htmlOpen) {
    const index = htmlOpen.index + htmlOpen[0].length;
    return `${html.slice(0, index)}\n  <head>\n    ${snippet}\n  </head>${html.slice(index)}`;
  }
  return `${snippet}\n${html}`;
}

function injectBeforeBodyEnd(html: string, snippet: string): string {
  const bodyClose = html.search(/<\/body\s*>/i);
  if (bodyClose >= 0) {
    return `${html.slice(0, bodyClose)}  ${snippet}\n  ${html.slice(bodyClose)}`;
  }
  return `${html}\n${snippet}`;
}

function buildDocumentHtml(input: BuildSlateHtmlOptions, title: string): string {
  const runtimeBase = runtimeBaseUrl(input.runtimeOrigin);
  const css = runtimeAssetUrl("document/document.css", input.runtimeOrigin);
  const script = runtimeAssetUrl("document/script.js", input.runtimeOrigin);
  const probe = runtimeAssetUrl("probe.js", input.runtimeOrigin);
  const meta = viewerMetaTag(input.viewer);
  const slateBase = slateBaseMetaTag(input);
  const base = input.baseHref ? `<base href="${escapeAttribute(input.baseHref)}">` : "";
  const context = viewerContextScript({
    title,
    runtimeBaseUrl: runtimeBase,
    viewer: input.viewer,
    surface: "document",
  });
  const source = documentSource(input.version.sourceFiles);

  if (source && /<html[\s>]/i.test(source)) {
    let html = source
      .replace(
        /https:\/\/cdn\.jsdelivr\.net\/npm\/@tempoxyz\/ds@[^"'\s)]+\/dist\/document\/document\.css/g,
        css,
      )
      .replace(
        /https:\/\/cdn\.jsdelivr\.net\/npm\/@tempoxyz\/ds@[^"'\s)]+\/dist\/document\/script\.js/g,
        script,
      );
    if (!/<meta\b[^>]*\bcharset\s*=/i.test(html)) html = injectIntoHead(html, '<meta charset="utf-8">');
    if (!/<meta\b[^>]*\bname\s*=\s*["']viewport["']/i.test(html)) html = injectIntoHead(html, '<meta name="viewport" content="width=device-width, initial-scale=1">');
    if (base && !/<base\b/i.test(html)) html = injectIntoHead(html, base);
    if (!/<meta\b[^>]*\bname\s*=\s*["']tock-slate["']/i.test(html)) html = injectIntoHead(html, meta);
    if (!/<meta\b[^>]*\bname\s*=\s*["']slate-base["']/i.test(html)) html = injectIntoHead(html, slateBase);
    if (!html.includes("window.__SLATE__")) html = injectIntoHead(html, context);
    if (!html.includes(css) && !/<link\b[^>]*\bhref\s*=\s*["'][^"']*document\/document\.css[^"']*["']/i.test(html)) {
      html = injectIntoHead(html, `<link rel="stylesheet" href="${escapeAttribute(css)}">`);
    }
    if (!html.includes(script) && !/<script\b[^>]*\bsrc\s*=\s*["'][^"']*document\/script\.js[^"']*["']/i.test(html)) {
      html = injectIntoHead(html, `<script defer src="${escapeAttribute(script)}"></script>`);
    }
    if (!html.includes(probe) && !/<script\b[^>]*\bsrc\s*=\s*["'][^"']*\/probe\.js[^"']*["']/i.test(html)) {
      html = injectBeforeBodyEnd(html, `<script type="module" src="${escapeAttribute(probe)}"></script>`);
    }
    return html;
  }

  const markup =
    source && source.trim()
      ? source.trim()
      : `<article class="doc" data-template="post"><h1>${escapeHtml(title)}</h1></article>`;
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${escapeHtml(title)}</title>
    ${meta}
    ${slateBase}
    ${base}
    ${context}
    <link rel="stylesheet" href="${escapeAttribute(css)}">
    <script defer src="${escapeAttribute(script)}"></script>
  </head>
  <body>
    ${markup}
    <script type="module" src="${escapeAttribute(probe)}"></script>
  </body>
</html>`;
}

const SLATE_PRODUCT_LAZY_PACKS = [
  { specifier: "@tanstack/react-virtual", file: "packs/tanstack-react-virtual.js" },
  { specifier: "@tanstack/react-table", file: "packs/tanstack-react-table.js" },
  { specifier: "@tanstack/react-query", file: "packs/tanstack-react-query.js" },
  { specifier: "dayjs", file: "packs/dayjs.js" },
  { specifier: "@dnd-kit/core", file: "packs/dnd-kit-core.js" },
  { specifier: "@dnd-kit/sortable", file: "packs/dnd-kit-sortable.js" },
  { specifier: "@dnd-kit/utilities", file: "packs/dnd-kit-utilities.js" },
  { specifier: "zod", file: "packs/zod.js" },
  { specifier: "marked", file: "packs/marked.js" },
  { specifier: "dompurify", file: "packs/dompurify.js" },
  { specifier: "minisearch", file: "packs/minisearch.js" },
  { specifier: "d3-dsv", file: "packs/d3-dsv.js" },
  { specifier: "swr", file: "packs/swr.js" },
  { specifier: "idb-keyval", file: "packs/idb-keyval.js" },
  { specifier: "zustand", file: "packs/zustand.js" },
  { specifier: "immer", file: "packs/immer.js" },
  { specifier: "fractional-indexing", file: "packs/fractional-indexing.js" },
  { specifier: "es-toolkit", file: "packs/es-toolkit.js" },
  { specifier: "nanoid", file: "packs/nanoid.js" },
  { specifier: "motion/mini", file: "packs/motion-mini.js" },
  { specifier: "react-resizable-panels", file: "packs/react-resizable-panels.js" },
  { specifier: "cmdk", file: "packs/cmdk.js" },
  { specifier: "react-hook-form", file: "packs/react-hook-form.js" },
  { specifier: "hotkeys-js", file: "packs/hotkeys-js.js" },
  { specifier: "fflate", file: "packs/fflate.js" },
  { specifier: "diff", file: "packs/diff.js" },
] as const;

function productImportMap(runtimeOrigin: string | undefined): Record<string, string> {
  const imports: Record<string, string> = {
    react: runtimeAssetUrl("react.js", runtimeOrigin),
    "react-dom/client": runtimeAssetUrl("react-dom-client.js", runtimeOrigin),
    "react-dom": runtimeAssetUrl("react-dom-client.js", runtimeOrigin),
    "react/jsx-runtime": runtimeAssetUrl("react-jsx-runtime.js", runtimeOrigin),
    "react/jsx-dev-runtime": runtimeAssetUrl("react-jsx-runtime.js", runtimeOrigin),
    "@tempoxyz/ds": runtimeAssetUrl("tds.js", runtimeOrigin),
    "@tempoxyz/ds/admin": runtimeAssetUrl("tds-admin.js", runtimeOrigin),
    "@tempoxyz/ds/icons": runtimeAssetUrl("tds-icons.js", runtimeOrigin),
    recharts: runtimeAssetUrl("recharts.js", runtimeOrigin),
    "@kiko/ui": runtimeAssetUrl("tds.js", runtimeOrigin),
    "@kiko/ui/headless": runtimeAssetUrl("studio-headless.js", runtimeOrigin),
    "@kiko/behaviors": runtimeAssetUrl("studio-behaviors.js", runtimeOrigin),
    "@kiko/amicro": runtimeAssetUrl("studio-amicro.js", runtimeOrigin),
    "@bklitui/ui/charts": runtimeAssetUrl("studio-bklit.js", runtimeOrigin),
    vaul: runtimeAssetUrl("studio-vaul.js", runtimeOrigin),
    sonner: runtimeAssetUrl("studio-sonner.js", runtimeOrigin),
  };
  for (const id of UI_SDK_MODULE_IDS) {
    imports["@ui-sdk/react/" + id] = runtimeAssetUrl("studio-sdk-" + id + ".js", runtimeOrigin);
  }
  for (const pack of SLATE_PRODUCT_LAZY_PACKS) {
    imports[pack.specifier] = runtimeAssetUrl(pack.file, runtimeOrigin);
  }
  return imports;
}

function productBootstrapScript(entryUrl: string): string {
  const spec = serializeForScript(entryUrl);
  return `<script type="module">
import * as React from "react";
import { createRoot } from "react-dom/client";
class SlateErrorBoundary extends React.Component {
  constructor(p) { super(p); this.state = { error: null }; }
  static getDerivedStateFromError(error) { return { error }; }
  componentDidCatch(error) { console.error(error); window.__SLATE_CRASH__?.(error); }
  render() {
    if (this.state.error) {
      return React.createElement("div", { role: "alert", "data-slate-crash": "1" },
        React.createElement("h2", null, "This app failed to render"),
        React.createElement("pre", null, String(this.state.error?.message || this.state.error))
      );
    }
    return this.props.children;
  }
}
import(${spec}).then((mod) => {
  const rootEl = document.getElementById("root");
  if (!rootEl) return;
  const mounted = rootEl.childElementCount > 0 || Object.keys(rootEl).some((k) => k.startsWith("__reactContainer$"));
  const Component = mod?.default;
  if (!mounted && Component !== undefined && Component !== null) {
    createRoot(rootEl).render(React.createElement(SlateErrorBoundary, null, React.createElement(Component)));
  }
}).catch((err) => {
  console.error(err);
  window.__SLATE_CRASH__?.(err);
});
</script>`;
}

function productCssLinks(input: BuildSlateHtmlOptions): string {
  const source = Object.values(input.version.sourceFiles ?? {}).join("\n");
  const links = [
    ...(source.includes("@ui-sdk/react/")
      ? [`    <link rel="stylesheet" href="${escapeAttribute(runtimeAssetUrl("studio-layer.css", input.runtimeOrigin))}">`]
      : []),
    ...(source.includes("@bklitui/ui/charts")
      ? [
          `    <link rel="stylesheet" href="${escapeAttribute(runtimeAssetUrl("charts-theme.css", input.runtimeOrigin))}">`,
          `    <link rel="stylesheet" href="${escapeAttribute(runtimeAssetUrl("bklit.css", input.runtimeOrigin))}">`,
        ]
      : []),
    ...(source.includes("@kiko/amicro")
      ? [`    <link rel="stylesheet" href="${escapeAttribute(runtimeAssetUrl("amicro.css", input.runtimeOrigin))}">`]
      : []),
  ];
  return links.join("\n");
}

function buildProductHtml(input: BuildSlateHtmlOptions, title: string): string {
  const meta = viewerMetaTag(input.viewer);
  const slateBase = slateBaseMetaTag(input);
  const base = input.baseHref ? `<base href="${escapeAttribute(input.baseHref)}">` : "";
  const runtimeBase = runtimeBaseUrl(input.runtimeOrigin);
  const hosts = input.version.serverMeta?.config.hosts ?? [];
  const appScript = `./_app/app.js?v=${encodeURIComponent(input.version.id)}`;
  const context = viewerContextScript({
    appId: input.app.id,
    slug: input.app.slug,
    title,
    versionId: input.version.id,
    runtimeBaseUrl: runtimeBase,
    entryUrl: appScript,
    viewer: input.viewer,
    hosts,
    theme: "light",
    surface: "product",
  });
  return `<!doctype html>
<html lang="en">
  <head>
    <script>${ZYZZ_INIT_SCRIPT}</script>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="color-scheme" content="light">
    <meta name="theme-color" content="#ffffff">
    <title>${escapeHtml(title)}</title>
    ${meta}
    ${slateBase}
    ${base}
    <link rel="stylesheet" href="${escapeAttribute(runtimeAssetUrl("tds.css", input.runtimeOrigin))}">
    ${productCssLinks(input)}
    <script type="importmap">${JSON.stringify({ imports: productImportMap(input.runtimeOrigin) }, null, 2)}</script>
    ${context}
    <script type="module" src="${escapeAttribute(runtimeAssetUrl("probe.js", input.runtimeOrigin))}"></script>
  </head>
  <body class="z-theme-tds_2f_web-theme z-theme-tds_2f_web_2f_variables-variables">
    <div id="root"></div>
    ${productBootstrapScript(appScript)}
  </body>
</html>`;
}

export function buildSlateHtml(input: BuildSlateHtmlOptions): string {
  const title = input.app.title.trim() || input.app.slug;
  return input.app.surface === "document"
    ? buildDocumentHtml(input, title)
    : buildProductHtml(input, title);
}
