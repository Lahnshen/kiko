import { ARTIFACT_RUNTIME_VERSION, type ArtifactSurfaceMode, type ArtifactThemeMode } from "@kiko/protocol/artifacts"
import { UI_SDK_WEB_SUBPATHS } from "./catalog.js"

export interface SandboxDocumentOptions {
  readonly runtimeBaseUrl: string
  readonly nonce: string
  readonly frameInstanceId: string
  readonly theme: ArtifactThemeMode
  readonly surface: ArtifactSurfaceMode
  readonly reducedMotion: boolean
  readonly revisionId?: string
  readonly revisionNumber?: number
  readonly customThemeCss?: string
}

/** Cache-busting revision query for unhashed runtime entrypoints in /artifact-runtime/v1/. */
export const ARTIFACT_RUNTIME_REV = "10"

export function buildRuntimeImportMap(runtimeBaseUrl: string): { readonly imports: Record<string, string> } {
  const base = runtimeBaseUrl.replace(/\/$/, "")
  const q = `?r=${ARTIFACT_RUNTIME_REV}`
  const imports: Record<string, string> = {
    preact: `${base}/preact.js${q}`,
    "preact/hooks": `${base}/preact-hooks.js${q}`,
    "preact/compat": `${base}/preact-compat.js${q}`,
    "preact/jsx-runtime": `${base}/preact-jsx-runtime.js${q}`,
    "@preact/signals": `${base}/preact-signals.js${q}`,
    htm: `${base}/htm.js${q}`,
    "@ui-sdk/web": `${base}/ui-sdk-web.js${q}`,
    "motion/mini": `${base}/motion-mini.js${q}`,
    "@tock/runtime": `${base}/tock-runtime.js${q}`,
    "@tock/artifacts": `${base}/tock-artifacts.js${q}`,
    "@tock/ui": `${base}/tock-ui.js${q}`,
    "@tock/charts": `${base}/tock-charts.js${q}`,
    "@tock/icons": `${base}/tock-icons.js${q}`,
    "@tanstack/table-core": `${base}/tanstack-table-core.js${q}`,
    "@tanstack/virtual-core": `${base}/tanstack-virtual-core.js${q}`,
    minisearch: `${base}/minisearch.js${q}`,
    sortablejs: `${base}/sortablejs.js${q}`,
    marked: `${base}/marked.js${q}`,
    dompurify: `${base}/dompurify.js${q}`,
    katex: `${base}/katex.js${q}`,
    "sugar-high": `${base}/sugar-high.js${q}`,
    "d3-dsv": `${base}/d3-dsv.js${q}`,
    "@dagrejs/dagre": `${base}/dagre.js${q}`,
    dayjs: `${base}/dayjs.js${q}`,
    rrule: `${base}/rrule.js${q}`,
    three: `${base}/three.js${q}`,
    jszip: `${base}/jszip.js${q}`,
    qrcode: `${base}/qrcode.js${q}`,
    valibot: `${base}/valibot.js${q}`,
  }
  for (const sub of UI_SDK_WEB_SUBPATHS) {
    imports[`@ui-sdk/web/${sub}`] = `${base}/ui-sdk-web/${sub}.js${q}`
  }
  return { imports }
}

/**
 * Minimal first-paint fallback before linked stylesheets finish loading.
 * Full Yuki v3 tokens (Lighter + Moss), Allo/Faculty Glyphic/Paper Mono fonts,
 * @ui-sdk/core layers, component styles, and chart styles come from the linked CSS files.
 */
const BASE_FALLBACK_CSS = `
@layer ui-sdk, yuki;
@layer ui-sdk {
  html, body { margin: 0; padding: 0; background: transparent; color-scheme: dark; }
  [hidden] { display: none !important; }
}
`

function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

export function buildSandboxCsp(runtimeOrigin: string): string {
  const safeOrigin = runtimeOrigin.replace(/[\r\n;]/g, "")
  return [
    "default-src 'none'",
    `script-src 'unsafe-inline' blob: ${safeOrigin}`,
    `style-src 'unsafe-inline' ${safeOrigin}`,
    `font-src ${safeOrigin} data:`,
    "img-src data: blob: https:",
    "connect-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "object-src 'none'",
  ].join("; ")
}

export function buildSandboxDocumentHtml(options: SandboxDocumentOptions): string {
  const base = options.runtimeBaseUrl.replace(/\/$/, "")
  const importMapJson = JSON.stringify(buildRuntimeImportMap(base)).replace(/</g, "\\u003c")
  let origin = "'self'"
  try {
    origin = new URL(base).origin
  } catch {
    origin = "'self'"
  }
  const csp = buildSandboxCsp(origin)
  const q = `?r=${ARTIFACT_RUNTIME_REV}`
  // Exact Yuki cascade order: @ui-sdk/core/layer.css -> @ui-sdk/core/web.css -> yuki-ui-sdk.css
  const cssLinks = [
    `<link rel="stylesheet" href="${escapeAttr(`${base}/ui-sdk-layer.css${q}`)}" />`,
    `<link rel="stylesheet" href="${escapeAttr(`${base}/ui-sdk-web.css${q}`)}" />`,
    `<link rel="stylesheet" href="${escapeAttr(`${base}/yuki-ui-sdk.css${q}`)}" />`,
  ].join("\n  ")
  const safeCustomCss = options.customThemeCss
    ? options.customThemeCss.replace(/<\/style/gi, "<\\/style")
    : ""
  const customStyle = safeCustomCss ? `<style data-yuki-override>${safeCustomCss}</style>` : ""
  const revIdAttr = options.revisionId ? ` data-revision-id="${escapeAttr(options.revisionId)}"` : ""
  const revNumAttr =
    typeof options.revisionNumber === "number" && Number.isInteger(options.revisionNumber) && options.revisionNumber >= 0
      ? ` data-revision-number="${options.revisionNumber}"`
      : ""
  const earlyErrorScript = `<script>(function(){var q=[],seen=Object.create(null);window.__tockEarlyErrors=q;function rec(msg,stack,src){var m=String(msg||"Uncaught error").trim().slice(0,2000);if(!m||seen[m]||q.length>=5)return;seen[m]=1;var d=document.documentElement.dataset;var n=d.revisionNumber!==undefined?Number(d.revisionNumber):undefined;q.push({message:m,stack:typeof stack==="string"?stack.slice(0,4000):undefined,phase:"runtime",source:src,revisionId:d.revisionId||undefined,revisionNumber:Number.isInteger(n)&&n>=0?n:undefined});}window.addEventListener("error",function(e){rec(e&&e.message||"Uncaught error",e&&e.error&&e.error.stack,"window.error");});window.addEventListener("unhandledrejection",function(e){var r=e&&e.reason;rec(r instanceof Error?r.message:String(r||"Unhandled rejection"),r instanceof Error?r.stack:undefined,"unhandledrejection");});})();</script>`

  return `<!doctype html>
<html lang="en" data-runtime-version="${ARTIFACT_RUNTIME_VERSION}" data-theme="${escapeAttr(options.theme)}" data-accent="dusk" data-surface="${escapeAttr(options.surface)}" data-reduced-motion="${options.reducedMotion ? "true" : "false"}" data-nonce="${escapeAttr(options.nonce)}" data-frame-id="${escapeAttr(options.frameInstanceId)}"${revIdAttr}${revNumAttr}>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="referrer" content="no-referrer" />
  <meta http-equiv="Content-Security-Policy" content="${escapeAttr(csp)}" />
  <style>${BASE_FALLBACK_CSS}</style>
  ${cssLinks}
  ${customStyle}
  <script type="importmap">${importMapJson}</script>
  ${earlyErrorScript}
</head>
<body>
  <div id="root"></div>
  <script type="module" src="${escapeAttr(`${base}/bootstrap.js${q}`)}"></script>
</body>
</html>`
}
