import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { SLATE_LAZY_PACKS } from "@kiko/slate-runtime/lazy-packs";

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = resolve(APP_ROOT, "../..");
const RUNTIME_SRC = resolve(REPO_ROOT, "apps/web/public/slate-runtime/v2");
const DIST = resolve(APP_ROOT, "dist");
const ASSETS_DIR = join(DIST, "assets");

/** Official `@tempoxyz/ds/dist/zyzz.js` pre-paint color-scheme initializer. */
const ZYZZ_INIT_SCRIPT =
  '(()=>{try{const value=JSON.parse(localStorage.getItem("zyzz")||"null");if(!value||typeof value!=="object"||Array.isArray(value))return;const root=document.documentElement;const catalog=new Map([]);if(Object.hasOwn(value,"set")&&typeof value.set==="string"&&catalog.has(value.set)){root.classList.remove(...catalog.values());root.classList.add(catalog.get(value.set))}const schemes=new Map([["dark","z_scheme-dark"],["light","z_scheme-light"],["light dark","z_scheme-light-dark"]]);if(Object.hasOwn(value,"colorScheme")){if(value.colorScheme===null){root.classList.remove(...schemes.values());root.style.removeProperty("color-scheme")}else if(schemes.has(value.colorScheme)){root.classList.remove(...schemes.values());root.classList.add(schemes.get(value.colorScheme));root.style.colorScheme=value.colorScheme}}}catch{}})();';

function buildImportMap(): Record<string, string> {
  const imports: Record<string, string> = {
    react: "/slate-runtime/v2/react.js",
    "react-dom/client": "/slate-runtime/v2/react-dom-client.js",
    "react-dom": "/slate-runtime/v2/react-dom-client.js",
    "react/jsx-runtime": "/slate-runtime/v2/react-jsx-runtime.js",
    "react/jsx-dev-runtime": "/slate-runtime/v2/react-jsx-runtime.js",
    "@tempoxyz/ds": "/slate-runtime/v2/tds.js",
    "@tempoxyz/ds/admin": "/slate-runtime/v2/tds-admin.js",
    "@tempoxyz/ds/icons": "/slate-runtime/v2/tds-icons.js",
    recharts: "/slate-runtime/v2/recharts.js",
    sucrase: "/assets/sucrase.js",
    "@kiko/slate-runtime/document-lint": "/assets/document-lint.js",
  };
  for (const pack of SLATE_LAZY_PACKS) {
    imports[pack.specifier] = `/slate-runtime/v2/${pack.file}`;
  }
  return imports;
}

const EXTERNAL_IMPORTS = Object.keys(buildImportMap());

async function main() {
  if (!existsSync(RUNTIME_SRC)) {
    throw new Error(`Missing Slate runtime at ${RUNTIME_SRC}. Run bun run slate:build first.`);
  }

  rmSync(DIST, { recursive: true, force: true });
  mkdirSync(ASSETS_DIR, { recursive: true });

  // 1. Copy the exact Slate v2 runtime assets so artifacts.kiko.works runs the identical runtime.
  cpSync(RUNTIME_SRC, join(DIST, "slate-runtime/v2"), { recursive: true });

  // 2. Bundle the workbench app, keeping all Slate runtime packages external (resolved via import map).
  await build({
    absWorkingDir: APP_ROOT,
    entryPoints: [join(APP_ROOT, "src/main.tsx")],
    outfile: join(ASSETS_DIR, "app.js"),
    bundle: true,
    format: "esm",
    minify: true,
    platform: "browser",
    target: ["es2022"],
    jsx: "automatic",
    jsxImportSource: "react",
    define: { "process.env.NODE_ENV": '"production"' },
    external: EXTERNAL_IMPORTS,
    logLevel: "warning",
  });

  // 3. Lazy Playground compiler (Sucrase) and Document Mode linter bundles.
  await Promise.all([
    build({
      absWorkingDir: APP_ROOT,
      stdin: {
        contents: 'export { transform } from "sucrase";',
        resolveDir: APP_ROOT,
        sourcefile: "sucrase-entry.ts",
        loader: "ts",
      },
      outfile: join(ASSETS_DIR, "sucrase.js"),
      bundle: true,
      format: "esm",
      minify: true,
      platform: "browser",
      target: ["es2022"],
      logLevel: "warning",
    }),
    build({
      absWorkingDir: APP_ROOT,
      stdin: {
        contents:
          'export { lint, classes, svgClasses, templates } from "@kiko/slate-runtime/document-lint";',
        resolveDir: APP_ROOT,
        sourcefile: "doc-lint-entry.ts",
        loader: "ts",
      },
      outfile: join(ASSETS_DIR, "document-lint.js"),
      bundle: true,
      format: "esm",
      minify: true,
      platform: "browser",
      target: ["es2022"],
      logLevel: "warning",
    }),
  ]);

  const appHash = createHash("sha256")
    .update(readFileSync(join(ASSETS_DIR, "app.js")))
    .digest("hex")
    .slice(0, 10);

  const importMap = JSON.stringify({ imports: buildImportMap() });
  const html = `<!doctype html>
<html lang="en">
  <head>
    <script>${ZYZZ_INIT_SCRIPT}</script>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="color-scheme" content="light">
    <meta name="theme-color" content="#ffffff">
    <title>Kiko Artifacts — Slate Runtime &amp; TDS Workbench</title>
    <link rel="stylesheet" href="/slate-runtime/v2/tds.css">
    <style>body{margin:0}</style>
    <script type="importmap">${importMap}</script>
  </head>
  <body class="z-theme-tds_2f_web-theme z-theme-tds_2f_web_2f_variables-variables">
    <div id="root"></div>
    <script type="module" src="/assets/app.js?v=${appHash}"></script>
  </body>
</html>
`;
  writeFileSync(join(DIST, "index.html"), html);
  console.log(`Built apps/artifacts/dist (app.js hash ${appHash})`);
}

await main();
