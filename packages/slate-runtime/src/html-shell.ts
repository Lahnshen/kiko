import { SLATE_LAZY_PACKS } from "./lazy-packs";
import { STUDIO_SDK_IDS } from "./studio-sdk-ids.generated";

export type SlateTheme = "light" | "dark" | "system" | (string & {});

export interface SlateProductHtmlOptions {
  readonly appId: string;
  readonly slug: string;
  readonly title: string;
  readonly versionId: string;
  readonly runtimeBaseUrl: string;
  readonly entryUrl: string;
  readonly viewer?: unknown;
  readonly hosts?: readonly string[];
  readonly theme?: SlateTheme;
  readonly basePath?: string;
  readonly modules?: readonly string[];
}

export interface SlateDocumentHtmlOptions {
  readonly html: string;
  readonly runtimeBaseUrl: string;
  readonly title?: string;
  readonly viewer?: unknown;
  readonly basePath?: string;
}

export interface SlateCspOptions {
  readonly hosts?: readonly string[];
  readonly runtimeOrigin?: string;
  readonly frameAncestors?: readonly string[] | string;
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttribute(value: string): string {
  return escapeHtml(value).replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function serializeForScript(value: unknown): string {
  const json = JSON.stringify(value === undefined ? null : value);
  if (json === undefined) return "null";
  return json
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function joinRuntimeUrl(baseUrl: string, asset: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  const path = asset.replace(/^\/+/, "");
  return `${base}/${path}`;
}

function runtimeAssets(runtimeBaseUrl: string) {
  return {
    tdsCss: joinRuntimeUrl(runtimeBaseUrl, "tds.css"),
    layerCss: joinRuntimeUrl(runtimeBaseUrl, "studio-layer.css"),
    bklitCss: joinRuntimeUrl(runtimeBaseUrl, "bklit.css"),
    chartsThemeCss: joinRuntimeUrl(runtimeBaseUrl, "charts-theme.css"),
    amicroCss: joinRuntimeUrl(runtimeBaseUrl, "amicro.css"),
    probe: joinRuntimeUrl(runtimeBaseUrl, "probe.js"),
    react: joinRuntimeUrl(runtimeBaseUrl, "react.js"),
    reactDomClient: joinRuntimeUrl(runtimeBaseUrl, "react-dom-client.js"),
    reactJsxRuntime: joinRuntimeUrl(runtimeBaseUrl, "react-jsx-runtime.js"),
    tds: joinRuntimeUrl(runtimeBaseUrl, "tds.js"),
    tdsAdmin: joinRuntimeUrl(runtimeBaseUrl, "tds-admin.js"),
    tdsIcons: joinRuntimeUrl(runtimeBaseUrl, "tds-icons.js"),
    recharts: joinRuntimeUrl(runtimeBaseUrl, "recharts.js"),
    headless: joinRuntimeUrl(runtimeBaseUrl, "studio-headless.js"),
    behaviors: joinRuntimeUrl(runtimeBaseUrl, "studio-behaviors.js"),
    bklit: joinRuntimeUrl(runtimeBaseUrl, "studio-bklit.js"),
    amicro: joinRuntimeUrl(runtimeBaseUrl, "studio-amicro.js"),
    vaul: joinRuntimeUrl(runtimeBaseUrl, "studio-vaul.js"),
    sonner: joinRuntimeUrl(runtimeBaseUrl, "studio-sonner.js"),
  };
}

export function productModuleLabels(sourceText: string): string[] {
  const modules: string[] = [];
  if (sourceText.includes("@ui-sdk/react/")) modules.push("@ui-sdk/react/");
  if (sourceText.includes("@bklitui/ui/charts")) modules.push("@bklitui/ui/charts");
  if (sourceText.includes("@kiko/amicro")) modules.push("@kiko/amicro");
  return modules;
}

function productImportMap(runtimeBaseUrl: string): Record<string, string> {
  const assets = runtimeAssets(runtimeBaseUrl);
  const imports: Record<string, string> = {
    react: assets.react,
    "react-dom/client": assets.reactDomClient,
    "react-dom": assets.reactDomClient,
    "react/jsx-runtime": assets.reactJsxRuntime,
    "react/jsx-dev-runtime": assets.reactJsxRuntime,
    "@tempoxyz/ds": assets.tds,
    "@tempoxyz/ds/admin": assets.tdsAdmin,
    "@tempoxyz/ds/icons": assets.tdsIcons,
    recharts: assets.recharts,
    "@kiko/ui": assets.tds,
    "@kiko/ui/headless": assets.headless,
    "@kiko/behaviors": assets.behaviors,
    "@kiko/amicro": assets.amicro,
    "@bklitui/ui/charts": assets.bklit,
    vaul: assets.vaul,
    sonner: assets.sonner,
  };
  for (const id of STUDIO_SDK_IDS) {
    imports["@ui-sdk/react/" + id] = joinRuntimeUrl(runtimeBaseUrl, "studio-sdk-" + id + ".js");
  }
  for (const pack of SLATE_LAZY_PACKS) {
    imports[pack.specifier] = joinRuntimeUrl(runtimeBaseUrl, pack.file);
  }
  return imports;
}

function colorSchemeFor(theme: SlateTheme | undefined): string {
  if (theme === "dark") return "dark";
  if (theme === "light") return "light";
  return "light dark";
}

/** Official `@tempoxyz/ds/dist/zyzz.js` pre-paint color-scheme initializer. */
const ZYZZ_INIT_SCRIPT =
  '(()=>{try{const value=JSON.parse(localStorage.getItem("zyzz")||"null");if(!value||typeof value!=="object"||Array.isArray(value))return;const root=document.documentElement;const catalog=new Map([]);if(Object.hasOwn(value,"set")&&typeof value.set==="string"&&catalog.has(value.set)){root.classList.remove(...catalog.values());root.classList.add(catalog.get(value.set))}const schemes=new Map([["dark","z_scheme-dark"],["light","z_scheme-light"],["light dark","z_scheme-light-dark"]]);if(Object.hasOwn(value,"colorScheme")){if(value.colorScheme===null){root.classList.remove(...schemes.values());root.style.removeProperty("color-scheme")}else if(schemes.has(value.colorScheme)){root.classList.remove(...schemes.values());root.classList.add(schemes.get(value.colorScheme));root.style.colorScheme=value.colorScheme}}}catch{}})();';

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

export function buildProductHtml(options: SlateProductHtmlOptions): string {
  const assets = runtimeAssets(options.runtimeBaseUrl);
  const theme: SlateTheme = options.theme ?? "light";
  const basePath = options.basePath ?? "/";
  const hosts = options.hosts ? [...options.hosts] : [];
  const context = {
    appId: options.appId,
    slug: options.slug,
    title: options.title,
    versionId: options.versionId,
    runtimeBaseUrl: options.runtimeBaseUrl,
    entryUrl: options.entryUrl,
    viewer: options.viewer ?? null,
    hosts,
    theme,
    surface: "product",
  };
  const importMap = JSON.stringify({ imports: productImportMap(options.runtimeBaseUrl) })
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e");
  const scheme = colorSchemeFor(theme);
  const themeColor = theme === "dark" ? "#141414" : "#ffffff";
  const modules = options.modules ?? [];
  const extraCss = [
    ...(modules.includes("@ui-sdk/react/") ? [`<link rel="stylesheet" href="${escapeAttribute(assets.layerCss)}" />`] : []),
    ...(modules.includes("@bklitui/ui/charts")
      ? [`<link rel="stylesheet" href="${escapeAttribute(assets.chartsThemeCss)}" />`, `<link rel="stylesheet" href="${escapeAttribute(assets.bklitCss)}" />`]
      : []),
    ...(modules.includes("@kiko/amicro") ? [`<link rel="stylesheet" href="${escapeAttribute(assets.amicroCss)}" />`] : []),
  ].join("\n");
  return `<!doctype html>
<html lang="en">
<head>
<script>${ZYZZ_INIT_SCRIPT}</script>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="color-scheme" content="${scheme}" />
<meta name="theme-color" content="${themeColor}" />
<meta name="slate-base" content="${escapeAttribute(basePath)}">
<title>${escapeHtml(options.title)}</title>
<link rel="stylesheet" href="${escapeAttribute(assets.tdsCss)}" />
${extraCss}
<script type="importmap">${importMap}</script>
<script>window.__SLATE__ = ${serializeForScript(context)}; window.__SLATE_VIEWER__ = window.__SLATE__.viewer;</script>
<script type="module" src="${escapeAttribute(assets.probe)}"></script>
</head>
<body class="z-theme-tds_2f_web-theme z-theme-tds_2f_web_2f_variables-variables">
<div id="root"></div>
${productBootstrapScript(options.entryUrl)}
</body>
</html>
`;
}

function rewriteDocumentLinks(html: string, cssUrl: string, scriptUrl: string) {
  let foundStylesheet = false;
  let foundScript = false;
  let output = html.replace(/href(\s*=\s*)(["'])([^"']*document\.css[^"']*)\2/gi, () => {
    foundStylesheet = true;
    return `href="${escapeAttribute(cssUrl)}"`;
  });
  output = output.replace(/<script\b[^>]*>/gi, (tag) => {
    const source = /\bsrc(\s*=\s*)(["'])([^"']+)\2/i.exec(tag);
    if (!source) return tag;
    const raw = source[3] ?? "";
    const path = raw.split(/[?#]/)[0] ?? "";
    if (!/(?:^|\/)(?:script|document)\.js$/i.test(path)) return tag;
    foundScript = true;
    let next = tag.replace(/\bsrc(\s*=\s*)(["'])[^"']*\2/i, `src="${escapeAttribute(scriptUrl)}"`);
    if (!/\bdefer\b/i.test(next)) next = next.replace(/^<script\b/i, "<script defer");
    return next;
  });
  return { html: output, foundStylesheet, foundScript };
}

export function buildDocumentHtml(options: SlateDocumentHtmlOptions): string {
  const assets = {
    css: joinRuntimeUrl(options.runtimeBaseUrl, "document/document.css"),
    script: joinRuntimeUrl(options.runtimeBaseUrl, "document/script.js"),
    probe: joinRuntimeUrl(options.runtimeBaseUrl, "probe.js"),
  };
  const title = options.title ?? "Document";
  const basePath = options.basePath ?? "/";
  const baseMeta = `<meta name="slate-base" content="${escapeAttribute(basePath)}">`;
  const context = {
    title,
    runtimeBaseUrl: options.runtimeBaseUrl,
    viewer: options.viewer ?? null,
    surface: "document",
  };
  const contextScript = `<script>window.__SLATE__ = ${serializeForScript(context)}; window.__SLATE_VIEWER__ = window.__SLATE__.viewer;</script>`;
  const probeScript = `<script type="module" src="${escapeAttribute(assets.probe)}"></script>`;
  const markup = options.html;

  if (/<html[\s>]/i.test(markup)) {
    const injectHead = (html: string, snippet: string): string => {
      const close = html.search(/<\/head\s*>/i);
      if (close >= 0) return `${html.slice(0, close)}${snippet}\n${html.slice(close)}`;
      const open = /<html[^>]*>/i.exec(html);
      if (open) {
        const end = open.index + open[0].length;
        return `${html.slice(0, end)}\n<head>\n${snippet}\n</head>${html.slice(end)}`;
      }
      return `${snippet}\n${html}`;
    };
    const rewritten = rewriteDocumentLinks(markup, assets.css, assets.script);
    let output = rewritten.html;
    if (!rewritten.foundStylesheet) {
      output = injectHead(output, `<link rel="stylesheet" href="${escapeAttribute(assets.css)}" />`);
    }
    if (!rewritten.foundScript) {
      output = injectHead(output, `<script defer src="${escapeAttribute(assets.script)}"></script>`);
    }
    if (/<title>[\s\S]*?<\/title>/i.test(output)) {
      output = output.replace(/<title>[\s\S]*?<\/title>/i, `<title>${escapeHtml(title)}</title>`);
    } else {
      output = injectHead(output, `<title>${escapeHtml(title)}</title>`);
    }
    const injectedHead = `${baseMeta}\n${contextScript}\n${probeScript}`;
    return injectHead(output, injectedHead);
  }

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="color-scheme" content="light dark" />
${baseMeta}
<title>${escapeHtml(title)}</title>
<link rel="stylesheet" href="${escapeAttribute(assets.css)}" />
${contextScript}
${probeScript}
<script defer src="${escapeAttribute(assets.script)}"></script>
</head>
<body>
${markup}
</body>
</html>
`;
}

function normalizeCspSource(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (
    trimmed === "'self'" ||
    trimmed === "'none'" ||
    trimmed === "*" ||
    trimmed.startsWith("'") ||
    /^[a-z][a-z0-9+.-]*:/i.test(trimmed)
  ) {
    return trimmed;
  }
  return `https://${trimmed}`;
}

function uniqueSources(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const normalized = normalizeCspSource(value);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

export function buildSlateCsp(options: SlateCspOptions = {}): string {
  const runtimeOrigin = options.runtimeOrigin?.trim().replace(/\/+$/, "");
  const hosts = uniqueSources(options.hosts ?? []);
  const rawAncestors =
    typeof options.frameAncestors === "string"
      ? [options.frameAncestors]
      : (options.frameAncestors ?? ["'self'"]);
  const ancestors = uniqueSources(rawAncestors);
  const scriptSources = ["'self'", "'unsafe-inline'", runtimeOrigin].filter(
    (value): value is string => Boolean(value),
  );
  const fontSources = ["'self'", "data:", runtimeOrigin].filter((value): value is string =>
    Boolean(value),
  );
  const connectSources = ["'self'", ...hosts];
  const frameAncestors = ancestors.length > 0 ? ancestors : ["'self'"];
  const directives = [
    "default-src 'none'",
    `script-src ${scriptSources.join(" ")}`,
    `style-src ${scriptSources.join(" ")}`,
    "img-src 'self' data: blob: https:",
    `font-src ${fontSources.join(" ")}`,
    `connect-src ${connectSources.join(" ")}`,
    "media-src 'self' data: blob: https:",
    "worker-src 'self' blob:",
    "frame-src 'self' https: blob: data:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    `frame-ancestors ${frameAncestors.join(" ")}`,
  ];
  return directives.join("; ");
}
